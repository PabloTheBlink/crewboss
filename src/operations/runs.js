/** Run, agent start, stop, steer, events, and launcher reply operations. */
import fs from 'node:fs';
import path from 'node:path';

import { TIER_SIZES } from '../config.js';
import { eventView, recordFinished, sayToRun } from '../events.js';
import { isDir } from '../fsutil.js';
import { loadConfiguredPersona, PERSONA_MODES } from '../personas.js';
import {
  DEFAULT_STOP_GRACE_MS, pidAlive, stopProcess, stopProcessGroup, waitUntilGone,
} from '../process.js';
import { sayToMember, sayToTask, sayToTeam } from '../recurring.js';
import { MAX_LOG_TAIL_BYTES, MAX_RUN_LOG_TAIL_BYTES, readRunFiles, runFile, runView } from '../rundir.js';
import * as runners from '../runners/index.js';
import { MESSAGE_DIRECTIONS } from '../store.js';
import { formatUsageCost, normalizeModelKey } from '../usage.js';
import {
  badRequest, bool, conflict, detached, id, limit, notFound, num, parseIntParam, schema, str, text, unsupported,
} from './schema.js';

const RUN_EVENTS_SHOWN = 200;
const TRANSCRIPT_EXCERPT_CHARS = 2000;

function eventViews(db, rows) {
  const runs = new Map();
  return rows.map((event) => {
    if (!runs.has(event.run_id)) runs.set(event.run_id, db.getRun(event.run_id));
    return eventView(db, event, runs.get(event.run_id));
  });
}

function formatRunLine(run) {
  const repo = run.repo ? `@${run.repo}` : '';
  const cost = typeof run.cost_usd === 'number' ? ` ($${run.cost_usd.toFixed(4)})` : '';
  const summary = (run.summary || run.task || '').replace(/\s+/g, ' ').slice(0, 100);
  return `#${run.id} ${run.kind} ${run.name}${repo} [${run.status}]${cost} ${summary}`.trimEnd();
}

function formatRunDetail(run) {
  const lines = [
    `#${run.id} ${run.kind} ${run.name}${run.repo ? `@${run.repo}` : ''} [${run.status}]`,
    `Started: ${run.started_at ?? '-'}  Ended: ${run.ended_at ?? '-'}  Exit: ${run.exit_code ?? '-'}`,
  ];
  if (run.tool || run.model || run.actual_model) {
    const modelLabel = run.actual_model && run.actual_model !== run.model
      ? `${run.tool ?? '?'}:${run.model ?? '?'} (actual: ${run.actual_model})`
      : `${run.tool ?? '?'}:${run.model ?? run.actual_model ?? '?'}`;
    lines.push(`Model: ${modelLabel}`);
  }
  if (run.session_id) lines.push(`Session: ${run.session_id}`);
  if (run.input_tokens != null || run.output_tokens != null || run.cached_tokens != null || run.cost_usd != null) {
    const parts = [];
    if (run.input_tokens != null) parts.push(`in=${run.input_tokens}`);
    if (run.output_tokens != null) parts.push(`out=${run.output_tokens}`);
    if (run.cached_tokens != null) parts.push(`cached=${run.cached_tokens}`);
    if (run.cost_usd != null) parts.push(`cost=$${run.cost_usd.toFixed(6)}`);
    lines.push(`Usage: ${parts.join('  ')}`);
  }
  if (run.accumulated_usage && run.accumulated_usage.runs > 1) {
    const u = run.accumulated_usage;
    lines.push(`Team round total (${u.runs} runs): in=${u.input_tokens}  out=${u.output_tokens}  cached=${u.cached_tokens}  cost=${formatUsageCost(u, { decimals: 6 })}`);
  }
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

/** Resolve the PID to signal for a running run (from runs.pid, or fallback to owner lock file). */
function resolveRunningPid(run, logsDir) {
  if (Number.isSafeInteger(run.pid) && run.pid > 0) return run.pid;
  if (!logsDir) return null;
  let lockFile = null;
  if (run.kind === 'task' && run.task_id) lockFile = path.join(logsDir, 'tasks', `${run.task_id}.lock`);
  else if (run.kind === 'team' && run.team_id) lockFile = path.join(logsDir, 'teams', `${run.team_id}.lock`);
  else if (run.kind === 'member' && run.member_id) lockFile = path.join(logsDir, 'members', `${run.member_id}.lock`);
  if (!lockFile) return null;
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Stop a running run's detached runner process group (`runner_pgid`, if recorded) and
 * its crewboss parent process (`pid`). Never signals an enclosing shell's process group.
 * Shared by `run_stop` and `run_steer`.
 */
async function stopRunProcesses(run, ctx, { store, config }) {
  const parentPid = resolveRunningPid(run, config.logsDir);
  const runnerPgid = Number.isSafeInteger(run.runner_pgid) && run.runner_pgid > 0 ? run.runner_pgid : null;
  const kill = ctx.kill ?? process.kill.bind(process);
  const graceMs = ctx.stopGraceMs;
  const killGraceMs = ctx.stopKillGraceMs ?? graceMs;
  const sleep = ctx.sleep;
  const defaultParentCheck = (p) => pidAlive(p, kill);
  const parentCheck = ctx.isParentAlive ?? ctx.isAlive ?? defaultParentCheck;

  // 1. Runner child has its own process group (`runner_pgid === child.pid`): stop that group first,
  // then ensure the crewboss agent/round parent finishes cleanly or is signalled directly (+parentPid).
  if (runnerPgid !== null) {
    const groupRes = await stopProcessGroup(runnerPgid, {
      kill,
      isAlive: ctx.isAlive,
      graceMs,
      killGraceMs,
      sleep,
    });
    let parentStopped = true;
    let parentSignals = [];
    if (parentPid && parentPid !== runnerPgid) {
      const naturalWaitMs = Math.min(250, graceMs ?? DEFAULT_STOP_GRACE_MS);
      const exitedNaturally = await waitUntilGone(parentPid, parentCheck, naturalWaitMs, 25, sleep);
      if (!exitedNaturally) {
        const parentRes = await stopProcess(parentPid, {
          kill,
          isAlive: parentCheck,
          sequence: ['SIGTERM', 'SIGKILL'],
          graceMs,
          killGraceMs,
          sleep,
        });
        parentStopped = parentRes.stopped;
        parentSignals = parentRes.signals;
      }
    }
    return {
      pid: parentPid ?? null,
      runnerPgid,
      signals: groupRes.signals,
      parentSignals,
      stopped: groupRes.stopped && parentStopped,
      groupStopped: groupRes.stopped,
      parentStopped,
    };
  }

  // 2. No runner_pgid recorded yet: try `-parentPid` (works when parent is a detached group leader);
  // if that returns ESRCH (parent is in a shell's group, not a group leader), signal `+parentPid` directly.
  if (parentPid !== null) {
    const groupRes = await stopProcessGroup(parentPid, {
      kill,
      isAlive: ctx.isAlive,
      graceMs,
      killGraceMs,
      sleep,
    });
    let signals = groupRes.signals;
    let parentStopped = groupRes.stopped;
    if (!groupRes.existed && parentCheck(parentPid)) {
      const parentRes = await stopProcess(parentPid, {
        kill,
        isAlive: parentCheck,
        sequence: ['SIGINT', 'SIGTERM', 'SIGKILL'],
        graceMs,
        killGraceMs,
        sleep,
      });
      signals = parentRes.signals;
      parentStopped = parentRes.stopped;
    }
    // Check if a runner child spawned while we were stopping the parent.
    const latestPgid = store.getRun(run.id)?.runner_pgid ?? null;
    let lateStopped = true;
    if (Number.isSafeInteger(latestPgid) && latestPgid > 0 && latestPgid !== parentPid) {
      const lateRes = await stopProcessGroup(latestPgid, {
        kill,
        isAlive: ctx.isAlive,
        graceMs,
        killGraceMs,
        sleep,
      });
      lateStopped = lateRes.stopped;
      if (lateRes.signals.length) signals = [...signals, ...lateRes.signals];
    }
    return {
      pid: parentPid,
      runnerPgid: Number.isSafeInteger(latestPgid) && latestPgid > 0 ? latestPgid : null,
      signals,
      parentSignals: [],
      stopped: parentStopped && lateStopped,
      groupStopped: lateStopped && parentStopped,
      parentStopped,
    };
  }

  return {
    pid: null,
    runnerPgid: null,
    signals: [],
    parentSignals: [],
    stopped: true,
    groupStopped: true,
    parentStopped: true,
  };
}

/** Safely append a note line to a run's agent.log when its log_dir lives inside logsDir. */
function appendRunLogNote(run, logsDir, textNote) {
  const file = runFile(run, logsDir, 'agent.log');
  if (!file) return false;
  try {
    fs.appendFileSync(file, textNote, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Build a fallback transcript summary prompt when continuing a run without session resume support. */
function buildTranscriptContinuationPrompt(store, config, run, message) {
  const files = readRunFiles(run, config.logsDir, { maxLogBytes: 0 });
  const parts = [`# Continuation of run #${run.id} (${run.kind} ${run.name})`];
  if (files.prompt?.text) {
    parts.push('', '## Previous task / prompt', files.prompt.text.trim().slice(0, TRANSCRIPT_EXCERPT_CHARS));
  }
  if (files.answer?.text) {
    parts.push('', '## Previous answer', files.answer.text.trim().slice(0, TRANSCRIPT_EXCERPT_CHARS));
  } else if (run.summary) {
    parts.push('', '## Previous summary', run.summary);
  }
  const priorEvents = store.listRunEvents({ runId: run.id, limit: 20 });
  if (priorEvents.length) {
    const lines = priorEvents.map((ev) => `- [${ev.direction}/${ev.kind}] ${ev.message}`);
    parts.push('', '## Transcript events', lines.join('\n'));
  }
  parts.push('', '# Follow-up message', message);
  return parts.join('\n');
}

function modelArgForRun(run) {
  if (!run.tool || !runners.TOOLS.has(run.tool)) return null;
  const cleanModel = normalizeModelKey(run.tool, run.model);
  if (!cleanModel) return null;
  return `${run.tool}:${cleanModel}`;
}

/** Continue a finished run: resume the same runner session when supported, else start a new run with a transcript summary. */
async function continueFinishedRun(ctx, run, message) {
  const { config, store, spawn, env = process.env } = ctx;
  const lookupRunner = ctx.getRunner ?? runners.getRunner;
  const runner = run.tool && runners.TOOLS.has(run.tool) ? lookupRunner(run.tool) : null;
  const canResume = Boolean(runner?.CAPABILITIES?.resume && run.session_id);

  if (run.kind === 'team' && run.team_id) {
    if (canResume) store.setTeamSession(run.team_id, run.session_id, ctx.nowIso);
    const delivered = await sayToTeam(config, store, run.team_id, message, {
      now: ctx.nowIso, spawnTeam: ctx.spawnTeam, spawn, env, lock: ctx.lock,
    });
    return {
      continued: true,
      owner_kind: 'team',
      owner_id: run.team_id,
      message_id: delivered.id,
      resumed_session: canResume,
      session_id: canResume ? run.session_id : null,
    };
  }
  if (run.kind === 'task' && run.task_id) {
    if (canResume) store.setTaskSession(run.task_id, run.session_id, ctx.nowIso);
    const delivered = await sayToTask(config, store, run.task_id, message, { now: ctx.nowIso, env });
    return {
      continued: true,
      owner_kind: 'task',
      owner_id: run.task_id,
      message_id: delivered.id,
      resumed_session: canResume,
      session_id: canResume ? run.session_id : null,
    };
  }
  if (run.kind === 'member' && run.member_id) {
    const delivered = await sayToMember(config, store, run.member_id, message, {
      now: ctx.nowIso, spawnTeam: ctx.spawnTeam, spawn, env, lock: ctx.lock,
    });
    return {
      continued: true,
      owner_kind: 'member',
      owner_id: run.member_id,
      message_id: delivered.id,
      resumed_session: false,
      session_id: null,
    };
  }

  // Agent run continuation: resume the same runner session when supported, else start a new run with transcript summary.
  const member = run.member_id ? store.getMember(run.member_id) : null;
  const personaName = member?.role ?? run.name;
  const workDir = run.work_dir && isDir(run.work_dir) ? run.work_dir : config.root;
  const prompt = canResume ? message : buildTranscriptContinuationPrompt(store, config, run, message);
  const modelArg = canResume ? modelArgForRun(run) : null;

  if (env.CREWBOSS_RUN_ID) {
    const notify = run.notify || env.CREWBOSS_NOTIFY || `run:${env.CREWBOSS_RUN_ID}`;
    const queuedId = store.reserveQueuedAgent({
      name: run.name,
      task: prompt,
      options: {
        persona: personaName,
        ...(member ? { member: member.name } : {}),
        ...(modelArg ? { model: modelArg } : {}),
        ...(workDir !== config.root ? { dir: workDir } : {}),
        ...(canResume ? { resumeSession: run.session_id } : {}),
      },
      notify,
      workDir,
      memberId: member?.id ?? null,
    });
    return {
      continued: true,
      continued_run_id: queuedId,
      status: 'queued',
      resumed_session: canResume,
      session_id: canResume ? run.session_id : null,
    };
  }

  const newRunId = store.startRun({
    kind: 'agent',
    name: run.name,
    memberId: member?.id ?? null,
    workDir,
    notify: run.notify ?? null,
    reserved: true,
  });
  const args = ['agent', personaName, prompt, '--run-id', String(newRunId)];
  if (member) args.push('--member', member.name);
  if (run.notify) args.push('--notify', run.notify);
  if (workDir !== config.root) args.push('--dir', workDir);
  if (modelArg) args.push('--model', modelArg);
  if (canResume) args.push('--resume-session', run.session_id);

  try {
    const pid = detached(spawn, args, config, env, (err) => {
      try {
        const current = store.getRun(newRunId);
        if (current?.status === 'running' && current.pid === null) {
          store.finishRun(newRunId, { status: 'error', exitCode: 1, summary: err.message });
        }
      } catch { /* Store may already be closed after child failure. */ }
    });
    return {
      continued: true,
      continued_run_id: newRunId,
      pid,
      status: 'running',
      resumed_session: canResume,
      session_id: canResume ? run.session_id : null,
    };
  } catch (err) {
    store.finishRun(newRunId, { status: 'error', exitCode: 1, summary: err.message });
    throw err;
  }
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
      const accumulatedUsage = run.kind === 'team' ? store.teamRoundUsage(run) : null;
      return {
        ...runView(run, config.logsDir, { fullTask: true, taskCache: ctx.taskCache }),
        ...(accumulatedUsage ? { accumulated_usage: accumulatedUsage } : {}),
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
    description: 'Read prompt.txt, answer.md, and bounded tail (or byte-offset chunk) of agent.log for a run.',
    inputSchema: schema({
      run_id: id,
      tail_bytes: num(`Maximum bytes from the end of agent.log (or chunk cap with since), from 1 to ${MAX_RUN_LOG_TAIL_BYTES}.`, { minimum: 1, maximum: MAX_RUN_LOG_TAIL_BYTES }),
      since: num('Byte offset in agent.log to read new output from.', { minimum: 0 }),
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
        if (query.get('since') !== null) {
          out.since = parseIntParam(query.get('since'), 'since', { minimum: 0 });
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
      const files = readRunFiles(run, config.logsDir, {
        maxLogBytes: a.tail_bytes ?? MAX_RUN_LOG_TAIL_BYTES,
        since: a.since ?? null,
      });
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
        log_size: files.log?.size ?? null,
        log_offset: files.log?.offset ?? null,
        next_offset: files.log?.next_offset ?? null,
      };
    },
  },
  {
    name: 'run.stop',
    mcp: 'run_stop',
    group: 'run',
    description: 'Stop a running run by sending SIGINT, then SIGTERM, then SIGKILL to its runner process group and stopping its parent process.',
    inputSchema: schema({ id }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    http: {
      method: 'POST',
      path: '/api/runs/:id/stop',
      paramPatterns: { id: '[0-9]+' },
      input: ([runId]) => ({ id: parseIntParam(runId, 'id') }),
    },
    cli: {
      words: 'run stop',
      positionals: ['id'],
      exitCode: (r) => (r.stopped === false ? 1 : 0),
      format: (r) => (r.stopped === false
        ? `run #${r.id} is still terminating (${r.summary}${r.signals?.length ? `, signals: ${r.signals.join(' -> ')}` : ''})\n`
        : `stopped run #${r.id} (${r.summary}${r.signals?.length ? `, signals: ${r.signals.join(' -> ')}` : ''})\n`),
    },
    async handler(ctx, a) {
      const { config, store } = ctx;
      const run = store.getRun(a.id);
      if (!run) throw notFound(`run not found: ${a.id}`);
      if (run.status !== 'running') throw conflict(`run ${run.id} is not running (${run.status})`);

      // Record user stop intent before signalling so the exiting parent preserves "stopped by user".
      store.markRunStopping(run.id, 'stopped by user');
      const stopRes = await stopRunProcesses(run, ctx, { store, config });
      const sigNote = stopRes.signals.length ? ` (${stopRes.signals.join(' -> ')})` : '';

      if (!stopRes.stopped) {
        appendRunLogNote(run, config.logsDir, `\nStop requested by user${sigNote}; process group still terminating\n`);
        const current = store.getRun(run.id);
        return {
          id: run.id,
          status: current?.status ?? 'running',
          summary: 'stopped by user',
          stopped: false,
          still_terminating: true,
          pid: stopRes.pid,
          runner_pgid: stopRes.runnerPgid,
          signals: stopRes.signals,
        };
      }

      appendRunLogNote(run, config.logsDir, `\nStopped by user${sigNote}\n`);
      const after = store.getRun(run.id);
      if (!after || after.status === 'running') {
        store.finishRun(run.id, {
          status: 'error',
          exitCode: null,
          summary: 'stopped by user',
          endedAt: ctx.nowIso,
          force: true,
        });
        recordFinished(store, run.id);
      } else if (after.summary !== 'stopped by user' || after.status !== 'error') {
        store.finishRun(run.id, {
          status: 'error',
          exitCode: after.exit_code ?? null,
          summary: 'stopped by user',
          endedAt: after.ended_at ?? ctx.nowIso,
          force: true,
        });
      }
      return {
        id: run.id,
        status: 'error',
        summary: 'stopped by user',
        stopped: true,
        pid: stopRes.pid,
        runner_pgid: stopRes.runnerPgid,
        signals: stopRes.signals,
      };
    },
  },
  {
    name: 'run.steer',
    scheduleAfterWrite: true,
    mcp: 'run_steer',
    group: 'run',
    description: 'Stop the current turn of a running run gracefully and resume the same session with a new message.',
    inputSchema: schema({
      id,
      message: text,
    }, ['id', 'message']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: {
      method: 'POST',
      path: '/api/runs/:id/steer',
      paramPatterns: { id: '[0-9]+' },
      input: ([runId], _, body) => ({ ...body, id: parseIntParam(runId, 'id') }),
    },
    cli: {
      words: 'run steer',
      positionals: ['id', 'message'],
      format: (r) => `steered run #${r.id} (session ${r.session_id}, pid ${r.pid})\n`,
    },
    async handler(ctx, a) {
      const { config, store, spawn, env = process.env } = ctx;
      const run = store.getRun(a.id);
      if (!run) throw notFound(`run not found: ${a.id}`);
      if (run.status !== 'running') throw conflict(`run ${run.id} is not running (${run.status})`);
      const lookupRunner = ctx.getRunner ?? runners.getRunner;
      const runner = run.tool && runners.TOOLS.has(run.tool) ? lookupRunner(run.tool) : null;
      if (!runner?.CAPABILITIES?.resume || !runner?.CAPABILITIES?.steer) {
        throw unsupported(`runner '${run.tool ?? 'unknown'}' does not support steer (session resume is not supported)`);
      }

      let sessionId = run.session_id ?? null;
      if (!sessionId) {
        const files = readRunFiles(run, config.logsDir, { maxLogBytes: MAX_RUN_LOG_TAIL_BYTES });
        if (files.log?.text) {
          const parsed = runner.parseOutput(files.log.text, { logText: files.log.text });
          if (parsed.sessionId) {
            sessionId = parsed.sessionId;
            store.setRunSession(run.id, sessionId);
          }
        }
      }
      if (!sessionId) {
        throw conflict(`run ${run.id} does not have a session id yet and cannot be steered`);
      }

      const msg = a.message.trim();
      appendRunLogNote(run, config.logsDir, `\n--- Steer (${ctx.nowIso}): ${msg} ---\n`);
      store.deliver('run', run.id, {
        direction: 'in',
        kind: 'reply',
        text: `STEER: ${msg}`,
        origin: env?.CREWBOSS_RUN_ID ? 'agent' : 'user',
        author: ctx.actor?.authenticated ? ctx.actor.name : null,
      });

      // Clear PID and runner_pgid before signalling so the preempted turn exits without finalizing the run.
      store.clearRunPid(run.id);
      const stopRes = await stopRunProcesses(run, ctx, { store, config });
      if (!stopRes.stopped) {
        throw conflict(`run ${run.id} is still terminating and cannot be steered yet`);
      }

      const member = run.member_id ? store.getMember(run.member_id) : null;
      const personaName = member?.role ?? run.name;
      const workDir = run.work_dir && isDir(run.work_dir) ? run.work_dir : config.root;
      const modelArg = modelArgForRun(run);
      const args = [
        'agent', personaName, msg,
        '--run-id', String(run.id),
        '--resume-session', sessionId,
        '--steer',
      ];
      if (member) args.push('--member', member.name);
      if (run.notify) args.push('--notify', run.notify);
      if (workDir !== config.root) args.push('--dir', workDir);
      if (modelArg) args.push('--model', modelArg);

      const newPid = detached(spawn, args, config, env, (err) => {
        try {
          const current = store.getRun(run.id);
          if (current?.status === 'running' && (current.pid === null || current.pid === newPid)) {
            store.finishRun(run.id, { status: 'error', exitCode: 1, summary: err.message });
          }
        } catch { /* Store may already be closed. */ }
      });
      store.setRunPid(run.id, newPid);
      return {
        id: run.id,
        status: 'running',
        session_id: sessionId,
        pid: newPid,
        steered: true,
        signals: stopRes.signals,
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
    scheduleAfterWrite: true,
    mcp: 'say',
    group: 'run',
    description: 'Reply to a running run, or continue a finished run in the same session when supported.',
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
      format: (event) => (event.continued
        ? `continued run ${event.run_id}${event.continued_run_id ? ` -> run #${event.continued_run_id}` : ''}${event.resumed_session ? ` (resumed session ${event.session_id})` : ''} (event #${event.id})\n`
        : `sent to run ${event.run_id} (event #${event.id})\n`),
    },
    async handler(ctx, a) {
      const { config, store, stderr } = ctx;
      const run = store.getRun(a.run_id);
      if (!run) throw notFound(`run not found: ${a.run_id}`);
      let warning = null;
      const result = await sayToRun(store, run, a.message.trim(), {
        remember: a.remember !== false && config.rememberAnswers,
        memoryMaxBytes: config.memoryMaxBytes,
        origin: ctx.env?.CREWBOSS_RUN_ID ? 'agent' : 'user',
        author: ctx.actor?.authenticated ? ctx.actor.name : null,
        warn: (message) => { warning = message; stderr?.write(`Warning: ${message}\n`); },
      });
      const base = { ...eventViews(store, [result])[0], ...(warning ? { warning } : {}) };
      if (run.status === 'running') return base;
      const continuation = await continueFinishedRun(ctx, run, a.message.trim());
      return { ...base, ...continuation };
    },
  },
];
