/** Personas, status, presence, and report operations. */
import { eventView } from '../events.js';
import { describeConfiguredPersonas } from '../personas.js';
import { livePresence, presenceLabel } from '../presence.js';
import { runView } from '../rundir.js';
import { id, limit, notFound, parseIntParam, schema, str } from './schema.js';

function reportTaskStatuses(ctx, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const tasks = ctx.store.listTasks({ recurring: null, ids: unique, status: 'all', includeRetired: true });
  return new Map(tasks.map((task) => [String(task.id), task.status]));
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
    name: 'personas.list',
    mcp: 'personas_list',
    description: 'List usable personas.',
    needsStore: false,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    description: 'Show store and sync status.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/status' },
    cli: {
      words: 'status',
      positionals: [],
      format: (s) => `sync: ${s.sync.length ? s.sync.map((e) => `${e.name} (${e.type})`).join(', ') : 'none'}\n`
        + `tasks: ${s.tasks}\nrecurring tasks: ${s.recurringTasks}\nfull-text search: ${s.fullTextSearch ? 'yes' : 'no'}\n`,
    },
    handler: (ctx) => ({
      sync: ctx.config.sync.map((ext) => ({ name: ext.name, type: ext.type })),
      tasks: ctx.store.listTasks({ recurring: false, status: 'all', includeRetired: false }).length,
      recurringTasks: ctx.store.listTasks({ recurring: true, status: 'all', includeRetired: false }).length,
      fullTextSearch: ctx.store.fts,
    }),
  },
  {
    name: 'presence.list',
    mcp: 'presence_list',
    description: 'List live sessions with their running agents.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/reports' },
    cli: {
      words: 'report list',
      positionals: [],
      format: (rows) => (rows.length
        ? `${rows.map((r) => `#${r.id} [${r.status}] ${r.source}: ${r.title} (${r.tasks_done}/${r.tasks_total} done)`).join('\n')}\n`
        : 'No reports.\n'),
    },
    handler(ctx, a) {
      const reports = ctx.store.listReports({ source: a.source ?? null, limit: a.limit ?? 50 })
        .map((report) => ({ ...report, findings: ctx.store.getReport(report.id).findings }));
      const statuses = reportTaskStatuses(ctx, reports.flatMap((report) => report.findings.map((finding) => finding.task_id)));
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    handler(ctx, a) {
      const report = ctx.store.getReport(a.id);
      if (!report) throw notFound(`report not found: ${a.id}`);
      return withReportTaskStatus(report, reportTaskStatuses(ctx, report.findings.map((finding) => finding.task_id)));
    },
  },
];
