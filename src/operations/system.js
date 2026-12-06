/** Routines, personas, status, presence, and report operations. */
import path from 'node:path';

import { eventView } from '../events.js';
import { nextRunAt } from '../launchd.js';
import { isLockHeld } from '../lock.js';
import { describeConfiguredPersonas } from '../personas.js';
import { livePresence, presenceLabel } from '../presence.js';
import { runView } from '../rundir.js';
import { bool, conflict, detached, id, limit, notFound, parseIntParam, schema, str } from './schema.js';

async function reportTaskStatuses(ctx, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  try {
    const tracker = ctx.taskTracker?.();
    if (typeof tracker?.listTasks !== 'function') return new Map();
    const tasks = await tracker.listTasks({ ids: unique, status: 'all' });
    return new Map(tasks.map((task) => [String(task.id), task.status]));
  } catch { return new Map(); }
}

function withReportTaskStatus(report, statuses) {
  const findings = report.findings.map((finding) => ({
    ...finding,
    task_status: finding.task_id ? statuses.get(String(finding.task_id)) ?? null : null,
  }));
  const withTasks = findings.filter((finding) => finding.task_id);
  return {
    ...report,
    findings,
    tasks_total: withTasks.length,
    tasks_done: withTasks.filter((finding) => finding.task_status === 'done').length,
  };
}

function formatPersonas(personas) {
  if (!personas.length) return 'No personas.\n';
  const width = (key) => Math.max(...personas.map((p) => String(p[key] ?? '-').length));
  const [nw, mw, sw, dw] = [width('name'), width('mode'), width('size'), width('dir')];
  return `${personas.map((p) => {
    const line = `${p.name.padEnd(nw)}  ${String(p.mode ?? '-').padEnd(mw)}  ${String(p.size ?? '-').padEnd(sw)}  ${String(p.dir ?? '-').padEnd(dw)}`
      + `${p.mod ? `  mod=${p.mod}` : ''}${p.error ? `  error: ${p.error}` : ''}`;
    return line.trimEnd();
  }).join('\n')}\n`;
}

function formatRoutines(routines, _input, ctx) {
  const lines = [];
  if (ctx?.config?.tasks?.stale_after_days !== undefined) {
    lines.push('tidy             on  task tidy  *-*-* 07:00:00  -  -');
  }
  for (const r of routines) {
    const choice = r.choice.startsWith('size ')
      ? `size=${r.choice.slice(5)}`
      : `tool=${r.choice.split(':', 1)[0]} model=${r.choice.slice(r.choice.indexOf(':') + 1)}`;
    const lastTime = r.last?.started_at ?? '-';
    const lastStatus = r.last?.status ?? '-';
    lines.push(
      `${r.name.padEnd(16)} ${(r.enabled ? 'on' : 'off').padEnd(3)} ${choice}  `
      + `${r.mod ? `mod=${r.mod}  ` : ''}${r.team ? `team=${r.team}  ` : ''}${r.schedule}  ${lastTime}  ${lastStatus}`,
    );
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function formatReport(report) {
  const lines = [
    `#${report.id} [${report.status}] ${report.title} (${report.source}, project ${report.project})`,
    `Tasks: ${report.tasks_done}/${report.tasks_total} done`,
  ];
  if (report.summary) lines.push(`Summary: ${report.summary}`);
  if (report.findings?.length) {
    lines.push('Findings:');
    for (const f of report.findings) {
      lines.push(`  [${f.severity}] ${f.title}${f.task_id ? ` (task ${f.task_id}: ${f.task_status ?? 'unknown'})` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export const SYSTEM_OPERATIONS = [
  {
    name: 'routines.list',
    mcp: 'routines_list',
    description: 'List configured routines.',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/routines' },
    cli: {
      words: 'routines list',
      positionals: [],
      format: formatRoutines,
    },
    async handler(ctx) {
      const { config, store } = ctx;
      let projects = [];
      try { projects = await ctx.listProjects(); } catch { /* Routines remain available without project names. */ }
      const projectNames = new Map(projects.map((project) => [String(project.id), String(project.name)]));
      return config.routines.map((r) => {
        let nextRun = null;
        if (r.enabled) {
          try { nextRun = nextRunAt(r.schedule, new Date())?.toISOString() ?? null; } catch { /* Unsupported schedule on platform. */ }
        }
        return {
          name: r.name,
          mod: r.mod ?? null,
          enabled: r.enabled,
          schedule: r.schedule,
          mode: r.mode,
          team: r.team ?? null,
          project: r.project,
          project_name: projectNames.get(String(r.project)) ?? String(r.project),
          choice: 'size' in r ? `size ${r.size}` : `${r.tool}:${r.model}`,
          running: isLockHeld(path.join(config.logsDir, 'routines', `${r.name}.lock`)),
          last: store.listRuns({ kind: 'routine', name: r.name, limit: 1 })[0] ?? null,
          next_run: nextRun,
        };
      });
    },
  },
  {
    name: 'routine.run',
    mcp: 'routine_run',
    description: 'Start a detached routine run.',
    needsStore: false,
    inputSchema: schema({
      name: str('Routine name.'),
      dry_run: bool('Run without tracker writes.'),
    }, ['name']),
    http: {
      method: 'POST',
      path: '/api/routines/:name/run',
      status: 202,
      input: ([name], _, body) => ({ ...body, name }),
    },
    cli: { words: 'routines run', surfaceOnly: true },
    handler(ctx, a) {
      const { config, spawn, env } = ctx;
      if (!config.routines.some((r) => r.name === a.name)) throw notFound(`unknown routine: ${a.name}`);
      if (isLockHeld(path.join(config.logsDir, 'routines', `${a.name}.lock`))) {
        throw conflict(`routine ${a.name} is already running`);
      }
      const pid = ctx.spawnRoutine
        ? ctx.spawnRoutine(config, a.name, a.dry_run === true)
        : detached(spawn, ['routines', 'run', a.name, ...(a.dry_run ? ['--dry-run'] : [])], config, env);
      return { started: true, routine: a.name, pid };
    },
  },
  {
    name: 'personas.list',
    mcp: 'personas_list',
    description: 'List usable personas.',
    needsStore: false,
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/personas' },
    cli: {
      words: 'personas list',
      positionals: [],
      format: formatPersonas,
    },
    handler: (ctx) => describeConfiguredPersonas(ctx.config),
  },
  {
    name: 'status.show',
    mcp: 'status',
    description: 'Show store and tracker status.',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/status' },
    cli: {
      words: 'status',
      positionals: [],
      format: (s) => `tracker: ${s.tracker}\nroutines: ${s.routines}\nfull-text search: ${s.fullTextSearch ? 'yes' : 'no'}\n`,
    },
    handler: (ctx) => ({
      tracker: ctx.config.tracker.type,
      routines: ctx.config.routines.length,
      fullTextSearch: ctx.store.fts,
    }),
  },
  {
    name: 'presence.list',
    mcp: 'presence_list',
    description: 'List live sessions with their running agents.',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/presence' },
    cli: {
      words: 'presence list',
      positionals: [],
      format: (rows) => (rows.length
        ? `${rows.map((r) => `${r.session} [${r.state}] ${r.label} (${r.agent_count} agents)`).join('\n')}\n`
        : 'No active sessions.\n'),
    },
    handler(ctx) {
      const db = ctx.store;
      const running = db.listRuns({ limit: 500 }).filter((run) => run.status === 'running' && !run.dry_run);
      return livePresence(db).map((row) => {
        const agents = running.filter((run) => run.notify === row.session);
        return {
          ...row,
          label: presenceLabel(row),
          agent_count: agents.length,
          agents: agents.map((run) => runView(run, ctx.config.logsDir, { taskCache: ctx.taskCache })),
          events: db.listRunEvents({ notify: row.session, direction: 'out', limit: 20 })
            .map((event) => eventView(db, event)),
        };
      });
    },
  },
  {
    name: 'reports.list',
    mcp: 'reports_list',
    description: 'List recent reports with current task totals.',
    inputSchema: schema({ source: str('Report source.'), limit }),
    http: { method: 'GET', path: '/api/reports' },
    cli: {
      words: 'report list',
      positionals: [],
      format: (rows) => (rows.length
        ? `${rows.map((r) => `#${r.id} [${r.status}] ${r.source}: ${r.title} (${r.tasks_done}/${r.tasks_total} done)`).join('\n')}\n`
        : 'No reports.\n'),
    },
    async handler(ctx, a) {
      const reports = ctx.store.listReports({ source: a.source ?? null, limit: a.limit ?? 50 })
        .map((report) => ({ ...report, findings: ctx.store.getReport(report.id).findings }));
      const statuses = await reportTaskStatuses(ctx, reports.flatMap((report) => report.findings.map((finding) => finding.task_id)));
      return reports.map((report) => {
        const { findings, ...summary } = withReportTaskStatus(report, statuses);
        return summary;
      });
    },
  },
  {
    name: 'report.show',
    mcp: 'report_show',
    description: 'Show a report and its findings with current task status.',
    inputSchema: schema({ id }, ['id']),
    http: {
      method: 'GET',
      path: '/api/reports/:id',
      paramPatterns: { id: '[0-9]+' },
      input: ([reportId]) => ({ id: parseIntParam(reportId, 'id') }),
    },
    cli: {
      words: 'report show',
      positionals: ['id'],
      format: formatReport,
    },
    async handler(ctx, a) {
      const report = ctx.store.getReport(a.id);
      if (!report) throw notFound(`report not found: ${a.id}`);
      return withReportTaskStatus(report, await reportTaskStatuses(ctx, report.findings.map((finding) => finding.task_id)));
    },
  },
];
