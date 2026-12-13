/** Run, agent start, events, and launcher reply operations. */
import fs from 'node:fs';
import path from 'node:path';

import { TIER_SIZES } from '../config.js';
import { eventView, sayToRun } from '../events.js';
import { loadConfiguredPersona, PERSONA_MODES } from '../personas.js';
import { MAX_LOG_TAIL_BYTES, MAX_RUN_LOG_TAIL_BYTES, readRunFiles, runView } from '../rundir.js';
import { MESSAGE_DIRECTIONS } from '../store.js';
import {
  badRequest, bool, conflict, detached, id, limit, notFound, num, parseIntParam, schema, str, text,
} from './schema.js';

const RUN_EVENTS_SHOWN = 200;

function eventViews(db, rows) {
  const runs = new Map();
  return rows.map((event) => {
    if (!runs.has(event.run_id)) runs.set(event.run_id, db.getRun(event.run_id));
    return eventView(db, event, runs.get(event.run_id));
  });
}

function formatRunLine(run) {
  const repo = run.repo ? `@${run.repo}` : '';
  const summary = (run.summary || run.task || '').replace(/\s+/g, ' ').slice(0, 100);
  return `#${run.id} ${run.kind} ${run.name}${repo} [${run.status}] ${summary}`.trimEnd();
}

function formatRunDetail(run) {
  const lines = [
    `#${run.id} ${run.kind} ${run.name}${run.repo ? `@${run.repo}` : ''} [${run.status}]`,
    `Started: ${run.started_at ?? '-'}  Ended: ${run.ended_at ?? '-'}  Exit: ${run.exit_code ?? '-'}`,
  ];
  if (run.tool || run.model) lines.push(`Model: ${run.tool ?? '?'}:${run.model ?? '?'}`);
  if (run.task) lines.push(`Task: ${run.task}`);
  if (run.summary) lines.push(`Summary: ${run.summary}`);
  if (run.answer) lines.push('', run.answer.trimEnd());
  return `${lines.join('\n')}\n`;
}

function formatRunLog(log) {
  const lines = [`#${log.run_id} ${log.kind} ${log.name} [${log.status}]`];
  if (log.prompt !== null) lines.push('', '--- prompt.txt ---', log.prompt.trimEnd());
  if (log.answer !== null) lines.push('', '--- answer.md ---', log.answer.trimEnd());
  if (log.log !== null) lines.push('', '--- agent.log ---', log.log.trimEnd());
  return `${lines.join('\n')}\n`;
}

export const RUN_OPERATIONS = [
  {
    name: 'agent.start',
    scheduleAfterWrite: true,
    mcp: 'agent_start',
    group: 'run',
    description: 'Start a detached persona run and return its reserved run ID.',
    inputSchema: schema({
      persona: str('Persona name.'),
      task: text,
      member: str('Member ID or name to attribute the run to.'),
      size: str('Model tier.', { enum: TIER_SIZES }),
      mode: str('Agent mode.', { enum: PERSONA_MODES }),
      model: str('Forced tool:model[@effort].'),
      dir: str('Working directory relative to the workspace root.'),
      notify: str('Notification target (e.g. team:<id>, member:<id>, task:<id>, or session name).'),
      allow_paid: bool('Allow paid candidates.'),
      dry_run: bool('Record a dry run without launching an agent runner.'),
    }, ['persona', 'task']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: { method: 'POST', path: '/api/runs', status: 202 },
    cli: {
      words: 'run start',
      positionals: ['persona', 'task'],
      format: (r) => r.status === 'queued' ? `queued agent run ${r.run_id}\n` : `run #${r.run_id} started (${r.persona}, pid ${r.pid})\n`,
    },
    handler(ctx, a) {
      const { config, store, spawn, env } = ctx;
      let member = null;
      if (a.member !== undefined) {
        member = store.getMember(a.member);
        if (!member) throw notFound(`member not found: ${a.member}`);
      }
      let persona;
      try { persona = loadConfiguredPersona(config, a.persona, { runMode: a.mode ?? member?.mode ?? null }); }
      catch (err) { throw badRequest(err.message); }
      const workDir = path.resolve(config.root, a.dir ?? persona.dir);
      if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
        throw badRequest(`working directory not found: ${workDir}`);
      }
      const runMode = a.mode ?? member?.mode ?? persona.mode;
      const runName = member ? member.name : persona.name;
      let explicitNotify = null;
      if (a.notify !== undefined) {
        const trimmed = String(a.notify).trim();
        if (!trimmed || /[\r\n]/.test(trimmed)) throw badRequest('notify must be a single nonempty line');
        explicitNotify = trimmed;
      }
      if (env.CREWBOSS_RUN_ID) {
        const notify = explicitNotify || env.CREWBOSS_NOTIFY || `run:${env.CREWBOSS_RUN_ID}`;
        const queuedId = store.reserveQueuedAgent({
          name: runName,
          task: a.task,
          options: {
            persona: a.persona,
            ...(member ? { member: member.name } : {}),
            ...(a.size !== undefined ? { size: a.size } : {}),
            ...(a.mode !== undefined ? { mode: a.mode } : {}),
            ...(a.model !== undefined ? { model: a.model } : {}),
            ...(a.dir !== undefined ? { dir: a.dir } : {}),
            ...(a.allow_paid ? { allowPaid: true } : {}),
            ...(a.dry_run ? { dryRun: true } : {}),
          },
          notify,
          workDir,
          dryRun: a.dry_run ?? false,
          preflightRequired: runMode === 'write' && persona.preflight.length > 0,
          memberId: member?.id ?? null,
        });
        return { run_id: queuedId, persona: persona.name, ...(member ? { member: member.name } : {}), status: 'queued' };
      }
      const runId = store.startRun({
        kind: 'agent', name: runName, memberId: member?.id ?? null, dryRun: a.dry_run ?? false, workDir,
        notify: explicitNotify,
        preflightRequired: runMode === 'write' && persona.preflight.length > 0, reserved: true,
      });
      const args = ['agent', a.persona, a.task, '--run-id', String(runId)];
      if (member) args.push('--member', member.name);
      if (explicitNotify) args.push('--notify', explicitNotify);
      for (const [key, flag] of [['size', '--size'], ['mode', '--mode'], ['model', '--model'], ['dir', '--dir']]) {
        if (a[key] !== undefined) args.push(flag, a[key]);
      }
      if (a.allow_paid) args.push('--allow-paid');
      if (a.dry_run) args.push('--dry-run');
      try {
        const pid = detached(spawn, args, config, env, (err) => {
          try {
            const run = store.getRun(runId);
            if (run?.status === 'running' && run.pid === null) {
              store.finishRun(runId, { status: 'error', exitCode: 1, summary: err.message });
            }
          } catch { /* Stream or store may already be closed after child failure. */ }
        });
        return { run_id: runId, persona: persona.name, ...(member ? { member: member.name } : {}), pid, status: 'running' };
      } catch (err) {
        store.finishRun(runId, { status: 'error', exitCode: 1, summary: err.message });
        throw err;
      }
    },
  },
  {
    name: 'run.show',
    mcp: 'run_show',
    group: 'run',
    view: 'detail',
    description: 'Show a run and its capped answer.',
    inputSchema: schema({ run_id: id }, ['run_id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/runs/:run_id',
      paramPatterns: { run_id: '[0-9]+' },
      input: ([runId]) => ({ run_id: parseIntParam(runId, 'run_id') }),
    },
    cli: {
      words: 'run show',
      positionals: ['run_id'],
      format: formatRunDetail,
    },
    handler(ctx, a) {
      const { config, store } = ctx;
      const run = store.getRun(a.run_id);
      if (!run) throw notFound(`run not found: ${a.run_id}`);
      const files = readRunFiles(run, config.logsDir, { maxLogBytes: MAX_LOG_TAIL_BYTES });
      return {
        ...runView(run, config.logsDir, { fullTask: true, taskCache: ctx.taskCache }),
        answer_path: files.answer?.path ?? null,
        answer: files.answer?.text ?? null,
        answer_truncated: files.answer?.truncated ?? false,
        prompt: files.prompt?.text ?? null,
        log_tail: files.log?.text ?? null,
        events: eventViews(store, store.listRunEvents({ runId: run.id, limit: RUN_EVENTS_SHOWN })),
      };
    },
  },
  {
    name: 'run.log',
    mcp: 'run_log',
    group: 'run',
    view: 'detail',
    description: 'Read prompt.txt, answer.md, and bounded tail of agent.log for a run.',
    inputSchema: schema({
      run_id: id,
      tail_bytes: num(`Maximum bytes from the end of agent.log, from 1 to ${MAX_RUN_LOG_TAIL_BYTES}.`, { minimum: 1, maximum: MAX_RUN_LOG_TAIL_BYTES }),
    }, ['run_id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/runs/:run_id/log',
      paramPatterns: { run_id: '[0-9]+' },
      input: ([runId], query) => {
        const out = { run_id: parseIntParam(runId, 'run_id') };
        if (query.get('tail_bytes') !== null) {
          out.tail_bytes = parseIntParam(query.get('tail_bytes'), 'tail_bytes', { minimum: 1, maximum: MAX_RUN_LOG_TAIL_BYTES });
        }
        return out;
      },
    },
    cli: {
      words: 'run log',
      positionals: ['run_id'],
      format: formatRunLog,
    },
    handler(ctx, a) {
      const { config, store } = ctx;
      const run = store.getRun(a.run_id);
      if (!run) throw notFound(`run not found: ${a.run_id}`);
      const files = readRunFiles(run, config.logsDir, { maxLogBytes: a.tail_bytes ?? MAX_RUN_LOG_TAIL_BYTES });
      return {
        run_id: run.id,
        kind: run.kind,
        name: run.name,
        status: run.status,
        prompt: files.prompt?.text ?? null,
        prompt_truncated: files.prompt?.truncated ?? false,
        answer: files.answer?.text ?? null,
        answer_truncated: files.answer?.truncated ?? false,
        log: files.log?.text ?? null,
        log_truncated: files.log?.truncated ?? false,
      };
    },
  },
  {
    name: 'runs.list',
    mcp: 'runs_list',
    group: 'run',
    view: 'list',
    description: 'List recent runs.',
    inputSchema: schema({
      kind: str('Run kind.', { enum: ['agent', 'task', 'team', 'member'] }),
      name: str('Persona, member, team, or task name.'),
      status: str('Run status.', { enum: ['running', 'ok', 'issues', 'error', 'skipped'] }),
      limit,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/runs' },
    cli: {
      words: 'runs list',
      positionals: [],
      format: (rows) => (rows.length ? `${rows.map(formatRunLine).join('\n')}\n` : 'No runs.\n'),
    },
    handler(ctx, a) {
      const { config, store } = ctx;
      return store.listRuns({ kind: a.kind ?? null, name: a.name ?? null, limit: 500 })
        .filter((r) => !a.status || r.status === a.status)
        .slice(0, a.limit ?? 50)
        .map((run) => runView(run, config.logsDir, { taskCache: ctx.taskCache }));
    },
  },
  {
    name: 'events.list',
    mcp: 'events',
    group: 'run',
    view: 'list',
    description: 'List agent and launcher messages.',
    inputSchema: schema({
      run_id: id,
      since: num('Return events after this event ID.', { minimum: 0 }),
      direction: str('Event direction.', { enum: MESSAGE_DIRECTIONS }),
      limit,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/events',
      input: (_, query) => {
        const out = {};
        const run = query.get('run') ?? query.get('run_id');
        if (run !== null) out.run_id = parseIntParam(run, 'run');
        if (query.get('since') !== null) out.since = parseIntParam(query.get('since'), 'since');
        if (query.get('direction') !== null) out.direction = query.get('direction');
        if (query.get('limit') !== null) out.limit = parseIntParam(query.get('limit'), 'limit');
        return out;
      },
    },
    cli: { words: 'events', surfaceOnly: true },
    handler(ctx, a) {
      const { store } = ctx;
      return eventViews(store, store.listRunEvents({
        runId: a.run_id ?? null, since: a.since ?? 0, direction: a.direction ?? null, limit: a.limit ?? 100,
      }));
    },
  },
  {
    name: 'run.say',
    mcp: 'say',
    group: 'run',
    description: 'Reply to a running agent or task; remember the answer by default.',
    inputSchema: schema({
      run_id: id,
      message: text,
      remember: bool('Remember this answer in the run scope.'),
    }, ['run_id', 'message']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    http: {
      method: 'POST',
      path: '/api/runs/:run_id/messages',
      paramPatterns: { run_id: '[0-9]+' },
      status: 201,
      input: ([runId], _, body) => ({ ...body, run_id: parseIntParam(runId, 'run_id') }),
    },
    cli: {
      words: 'say',
      positionals: ['run_id', 'message'],
      negatedBooleans: { 'no-remember': 'remember' },
      format: (event) => `sent to run ${event.run_id} (event #${event.id})\n`,
    },
    handler(ctx, a) {
      const { config, store, stderr } = ctx;
      const run = store.getRun(a.run_id);
      if (!run) throw notFound(`run not found: ${a.run_id}`);
      if (run.status !== 'running') throw conflict(`run ${run.id} already finished (${run.status}); nobody will read it`);
      let warning = null;
      const result = sayToRun(store, run, a.message.trim(), {
        remember: a.remember !== false && config.rememberAnswers,
        memoryMaxBytes: config.memoryMaxBytes,
        origin: ctx.env?.CREWBOSS_RUN_ID ? 'agent' : 'user',
        warn: (message) => { warning = message; stderr?.write(`Warning: ${message}\n`); },
      });
      return { ...eventViews(store, [result])[0], ...(warning ? { warning } : {}) };
    },
  },
];
