/** Personas, status, doctor, presence, and report operations. */
import { runDoctor } from '../doctor.js';
import { eventView } from '../events.js';
import { describeConfiguredPersonas } from '../personas.js';
import { livePresence, presenceLabel } from '../presence.js';
import { runView } from '../rundir.js';
import { formatUsageCost } from '../usage.js';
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

function readPersistedServeStatus(store) {
  const raw = store.getMeta('serve_status');
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

function formatStatus(s) {
  const lines = [
    `sync: ${s.sync.length ? s.sync.map((e) => `${e.name} (${e.type})`).join(', ') : 'none'}`,
    `tasks: ${s.tasks}`,
    `recurring tasks: ${s.recurringTasks}`,
    `full-text search: ${s.fullTextSearch ? 'yes' : 'no'}`,
  ];
  if (s.serve) {
    const uptimeSec = Math.round((s.serve.uptime_ms ?? 0) / 1000);
    const passInfo = s.serve.last_pass_at
      ? `${s.serve.last_pass_at} (${s.serve.last_pass_duration_ms ?? 0}ms)`
      : 'none';
    lines.push(`serve: uptime ${uptimeSec}s, last pass ${passInfo}`);
  } else {
    lines.push('serve: no status snapshot');
  }
  lines.push(`services: ${s.services.length ? s.services.map((svc) => `${svc.name} [${svc.kind}/${svc.state}, restarts=${svc.restarts}]`).join(', ') : 'none'}`);
  lines.push(`deliveries: ${s.deliveries.length ? s.deliveries.map((d) => `${d.channel} (pending=${d.pending}${d.last_error ? `, error=${d.last_error}` : ''})`).join(', ') : 'none'}`);
  lines.push(`running rounds: ${s.running_rounds.length}`);
  lines.push(`error backoff: ${s.error_backoff.length}`);
  lines.push(`sync outbox backlog: ${s.sync_outbox.pending}`);
  if (s.usage_today) {
    const u = s.usage_today;
    lines.push(`usage today: ${u.runs} runs, in=${u.input_tokens}, out=${u.output_tokens}, cached=${u.cached_tokens}, cost=${formatUsageCost(u)}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatDoctor(report) {
  const lines = report.checks.map((c) => {
    const tag = c.ok ? '[ok]  ' : '[FAIL]';
    const base = `${tag} ${c.check}: ${c.detail}`;
    return c.fix ? `${base}\n       fix: ${c.fix}` : base;
  });
  return `${lines.join('\n')}\n`;
}

export const SYSTEM_OPERATIONS = [
  {
    name: 'personas.list',
    mcp: 'personas_list',
    group: 'system',
    view: 'list',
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
    group: 'system',
    view: 'detail',
    description: 'Show serve health, supervised services/channels, deliveries, rounds, backoff, and store/sync status.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/status' },
    cli: {
      words: 'status',
      positionals: [],
      format: formatStatus,
    },
    handler(ctx) {
      const nowVal = ctx.clock ? ctx.clock() : Date.now();
      const nowMs = nowVal instanceof Date ? nowVal.getTime() : Number(nowVal);
      const nowIso = new Date(nowMs).toISOString();
      const live = ctx.serveStatus?.() ?? null;
      const snap = live ?? readPersistedServeStatus(ctx.store);
      let serve = null;
      if (snap) {
        const startedMs = Date.parse(snap.started_at);
        const updatedMs = Date.parse(snap.updated_at);
        serve = {
          pid: snap.pid ?? null,
          started_at: snap.started_at ?? null,
          updated_at: snap.updated_at ?? null,
          uptime_ms: Number.isFinite(startedMs)
            ? Math.max(0, (live ? nowMs : (Number.isFinite(updatedMs) ? updatedMs : nowMs)) - startedMs)
            : null,
          age_ms: Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : null,
          last_pass_at: snap.last_pass_at ?? null,
          last_pass_duration_ms: snap.last_pass_duration_ms ?? null,
        };
      }
      const configuredChannels = (ctx.config.channels ?? []).map((c) => c.name);
      const midnight = new Date(nowMs);
      midnight.setHours(0, 0, 0, 0);
      const usageToday = ctx.store.usageSummary({ since: midnight.toISOString(), until: nowIso }).totals;
      return {
        sync: ctx.config.sync.map((ext) => ({ name: ext.name, type: ext.type })),
        tasks: ctx.store.listTasks({ recurring: false, status: 'all', includeRetired: false }).length,
        recurringTasks: ctx.store.listTasks({ recurring: true, status: 'all', includeRetired: false }).length,
        fullTextSearch: ctx.store.fts,
        serve,
        services: snap?.services ?? [],
        deliveries: ctx.store.channelDeliverySummary(configuredChannels),
        running_rounds: ctx.store.listRunningRounds(),
        error_backoff: ctx.store.listErrorBackoff({
          now: nowIso,
          baseMinutes: ctx.config.policy?.errorBackoffMinutes ?? 30,
        }),
        sync_outbox: ctx.store.syncOutboxSummary(),
        usage_today: usageToday,
      };
    },
  },
  {
    name: 'doctor.check',
    mcp: 'doctor',
    group: 'system',
    view: 'detail',
    description: 'Run read-only diagnostic checks on config, runners, mods, skills, serve service, store, and logs.',
    needsStore: false,
    skipMods: true,
    allowInvalidConfig: true,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/doctor' },
    cli: {
      words: 'doctor',
      positionals: [],
      exitCode: (report) => (report.ok ? 0 : 1),
      format: formatDoctor,
    },
    handler(ctx) {
      return runDoctor({
        config: ctx.config,
        configPath: ctx.configPath ?? ctx.config?.path,
        configError: ctx.configError ?? null,
        store: ctx.store ?? null,
        serveStatus: ctx.serveStatus ?? null,
        env: ctx.env,
        spawn: ctx.spawn,
        git: ctx.git,
        which: ctx.which,
        platform: ctx.platform,
        unitDir: ctx.unitDir,
        agentsDir: ctx.agentsDir,
        binPath: ctx.binPath,
        checkWritable: ctx.checkWritable,
        clock: ctx.clock,
      });
    },
  },
  {
    name: 'presence.list',
    mcp: 'presence_list',
    group: 'system',
    view: 'list',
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
    group: 'system',
    view: 'list',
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
    group: 'system',
    view: 'detail',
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
