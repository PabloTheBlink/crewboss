/** Ongoing duty operations. */
import path from 'node:path';

import { TIER_SIZES } from '../config.js';
import {
  DEFAULT_ROUND_TIMEOUT_MINUTES, DUTY_STATUSES, dutyView, MAX_ROUND_TIMEOUT_MINUTES, resolveMember, resolveTeam, sayToDuty,
  validateDuty, validateDutyMessage, validateDutyMessageAfter, validateDutyMessageAuthor, validateDutyPersona,
  validateDutyRunsOptions, validateDutyUpdate, validateWakeReason,
} from '../duties.js';
import { isLockHeld } from '../lock.js';
import { PERSONA_MODES } from '../personas.js';
import {
  badRequest, bool, conflict, detached, limit, notFound, nullableStr, num, prop, schema, str, taskId, text,
} from './schema.js';

function formatDuty(duty) {
  const local = (value) => (value ? new Date(value).toLocaleString() : 'never');
  const lines = [
    `${duty.title} (${duty.id})`,
    `Status: ${duty.awaiting_reply ? 'waiting for reply' : duty.status}`,
    `Mode: ${duty.mode}`,
    `Size: ${duty.size ?? 'automatic'}`,
    `Persona: ${duty.persona ?? 'none'}`,
    `Project: ${duty.project ?? 'none'}`,
    ...(duty.member_id ? [`Member: ${duty.member_id}`] : []),
    ...(duty.team_id ? [`Team: ${duty.team_id}`] : []),
    `Round timeout: ${duty.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES} min${duty.timeout_minutes ? '' : ' (default)'}`,
    `Deep rounds: ${duty.deep_size ? `${duty.deep_size}${duty.deep_allow_paid ? ', paid models allowed' : ', no paid models'}, at most ${duty.deep_max_per_hour ?? 4} per hour` : 'off'}`,
    ...(duty.wake_reasons?.length ? ['Pending wake reasons:', ...duty.wake_reasons.map((r) => `  - ${r}`)] : []),
    `Next check: ${local(duty.next_check_at)}`,
    `Last run: ${local(duty.last_run_at)}`,
    `Goal: ${duty.goal}`,
    'Last runs:',
  ];
  if (!duty.runs.length) lines.push('  none');
  for (const run of duty.runs) {
    const plan = run.model || run.tier ? ` (${run.deep ? 'deep' : 'sweep'}, ${run.tier ?? '?'}, ${run.model ?? 'no model'})` : '';
    lines.push(`  ${local(run.started_at)} [${run.status}]${plan} ${run.summary || '(no summary)'}`);
    lines.push(`    Actions: ${run.actions.length ? run.actions.join('; ') : 'none'}`);
  }
  lines.push('Recent messages:');
  if (!duty.messages.length) lines.push('  none');
  for (const message of duty.messages) {
    lines.push(`  ${local(message.at)} ${message.direction} ${message.kind}${message.author ? ` [${message.author}]` : ''}: ${message.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatDutyLine(d) {
  return `${d.id} ${d.status} ${d.title}\n`;
}

function checkDutyPersona(config, duty) {
  try { validateDutyPersona(config, duty); }
  catch (err) { throw badRequest(err.message); }
}

function needTeam(db, ref) {
  try { return resolveTeam(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needMember(db, ref) {
  try { return resolveMember(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needDuty(db, id) {
  const duty = db.getDuty(id);
  if (!duty) throw notFound(`duty not found: ${id}`);
  return duty;
}

export const DUTY_OPERATIONS = [
  {
    name: 'duty.add',
    mcp: 'duty_add',
    description: 'Create an ongoing duty.',
    inputSchema: schema({
      goal: text,
      title: text,
      persona: text,
      size: str('Tier.', { enum: TIER_SIZES }),
      mode: str('Mode.', { enum: PERSONA_MODES }),
      project: text,
      assignee: text,
      member: str('Owner member ID or name.'),
      timeout_minutes: prop(['integer', 'null'], 'Round time limit in minutes.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      deep_size: str('Tier for deep rounds; omit to never escalate.', { enum: TIER_SIZES }),
      deep_allow_paid: bool('Let deep rounds use paid candidates (default false).'),
      deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100 (default 4).', { minimum: 0, maximum: 100 }),
    }, ['goal']),
    validate: (a) => { validateDuty(a); },
    http: { method: 'POST', path: '/api/duties', status: 201 },
    cli: {
      words: 'duty add',
      positionals: ['goal'],
      boolPairs: { deep_allow_paid: ['deep-allow-paid', 'no-deep-allow-paid'] },
      format: formatDutyLine,
    },
    handler(ctx, a) {
      const duty = validateDuty(a);
      checkDutyPersona(ctx.config, duty);
      const member_id = duty.member !== undefined ? needMember(ctx.store, duty.member).id : null;
      return ctx.store.createDuty({ ...duty, member_id }, ctx.nowIso);
    },
  },
  {
    name: 'duty.update',
    mcp: 'duty_update',
    description: 'Update ongoing duty fields; pass null to clear persona, size, project, assignee, or member.',
    inputSchema: schema({
      id: taskId,
      title: text,
      goal: text,
      persona: nullableStr('Persona name, or null to clear.'),
      size: nullableStr('Tier, or null to inherit.', { enum: [...TIER_SIZES, null] }),
      mode: str('Mode.', { enum: PERSONA_MODES }),
      project: nullableStr('Project ID, or null to clear.'),
      assignee: nullableStr('Assignee, or null to clear.'),
      member: nullableStr('Owner member ID or name, or null to clear.'),
      timeout_minutes: prop(['integer', 'null'], 'Round time limit in minutes, or null to clear.', { minimum: 1, maximum: MAX_ROUND_TIMEOUT_MINUTES }),
      deep_size: nullableStr('Tier for deep rounds, or null to never escalate.', { enum: [...TIER_SIZES, null] }),
      deep_allow_paid: bool('Let deep rounds use paid candidates.'),
      deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100.', { minimum: 0, maximum: 100 }),
    }, ['id']),
    validate(a) {
      const { id: _id, ...rawChanges } = a;
      validateDutyUpdate(rawChanges);
    },
    http: { method: 'PATCH', path: '/api/duties/:id', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'duty update',
      positionals: ['id'],
      clearFlags: {
        'no-persona': 'persona',
        'no-size': 'size',
        'no-project': 'project',
        'no-assignee': 'assignee',
        'no-member': 'member',
        'no-timeout-minutes': 'timeout_minutes',
        'no-deep-size': 'deep_size',
      },
      boolPairs: { deep_allow_paid: ['deep-allow-paid', 'no-deep-allow-paid'] },
      format: formatDutyLine,
    },
    handler(ctx, a) {
      const existing = needDuty(ctx.store, a.id);
      const { id: _id, ...rawChanges } = a;
      const changes = validateDutyUpdate(rawChanges);
      if (changes.member !== undefined) {
        changes.member_id = changes.member === null ? null : needMember(ctx.store, changes.member).id;
        delete changes.member;
      }
      if (changes.persona !== undefined || changes.mode !== undefined) {
        checkDutyPersona(ctx.config, { ...existing, ...changes });
      }
      return ctx.store.updateDuty(a.id, changes, ctx.nowIso);
    },
  },
  {
    name: 'duty.list',
    mcp: 'duty_list',
    description: 'List duties.',
    inputSchema: schema({
      status: str('Duty status.', { enum: [...DUTY_STATUSES, 'all'] }),
      member: str('Filter by owner member ID or name.'),
    }),
    http: { method: 'GET', path: '/api/duties' },
    cli: {
      words: 'duty list',
      positionals: [],
      format: (rows) => `${rows.map((d) => `${d.id} ${d.awaiting_reply ? 'waiting for reply' : d.status} ${d.title}`).join('\n')}\n`,
    },
    handler(ctx, a) {
      const memberId = a.member !== undefined ? needMember(ctx.store, a.member).id : null;
      return ctx.store.listDuties({ status: a.status ?? 'all', memberId });
    },
  },
  {
    name: 'duty.runs',
    mcp: 'duty_runs',
    description: 'List duty, team, and member rounds, oldest first; changed_since includes newly started or finished rounds.',
    inputSchema: schema({
      after: num('Return rounds after this ID.', { minimum: 0 }),
      team: str('Filter by team ID or name.'),
      member: str('Filter by member ID or name.'),
      limit,
      changed_since: str('ISO datetime with timezone; include rounds started or finished since then.'),
    }),
    validate(a) {
      validateDutyRunsOptions({ after: a.after ?? null, limit: a.limit ?? null, changedSince: a.changed_since ?? null });
    },
    http: { method: 'GET', path: '/api/duty-runs' },
    cli: {
      words: 'duty runs',
      positionals: [],
      format: (runs) => `${runs.map((run) => `#${run.id} ${run.team?.name ?? '—'} · ${run.duty?.title ?? run.name} [${run.status}] ${run.started_at}→${run.ended_at ?? '—'} ${(run.summary ?? '').replace(/\s+/g, ' ').slice(0, 100)}`).join('\n')}\n`,
    },
    handler(ctx, a) {
      const teamId = a.team !== undefined ? needTeam(ctx.store, a.team).id : null;
      const memberId = a.member !== undefined ? needMember(ctx.store, a.member).id : null;
      return ctx.store.listRunsFeed({
        ...validateDutyRunsOptions({ after: a.after ?? null, limit: a.limit ?? null, changedSince: a.changed_since ?? null }),
        teamId, memberId,
      });
    },
  },
  {
    name: 'duty.show',
    mcp: 'duty_show',
    description: 'Show a duty and recent runs.',
    inputSchema: schema({ id: taskId }, ['id']),
    http: { method: 'GET', path: '/api/duties/:id', input: ([id]) => ({ id }) },
    cli: { words: 'duty show', positionals: ['id'], format: formatDuty },
    handler(ctx, a) {
      const duty = dutyView(ctx.store, a.id);
      if (!duty) throw notFound(`duty not found: ${a.id}`);
      return duty;
    },
  },
  {
    name: 'duty.messages',
    mcp: 'duty_messages',
    description: 'List a duty conversation.',
    inputSchema: schema({
      id: taskId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    validate(a) {
      if (a.after !== undefined) validateDutyMessageAfter(a.after);
    },
    http: { method: 'GET', path: '/api/duties/:id/messages', pathParams: ['id'] },
    cli: {
      words: 'duty messages',
      positionals: ['id'],
      format: (messages) => `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind}${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`,
    },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      return ctx.store.listMessages('duty', a.id, {
        limit: a.limit ?? 50,
        after: validateDutyMessageAfter(a.after),
        conversationOnly: true,
      });
    },
  },
  {
    name: 'duty.say',
    mcp: 'duty_say',
    description: 'Send a message to a duty.',
    inputSchema: schema({
      id: taskId,
      text,
      author: str('Message author, at most 80 characters.'),
    }, ['id', 'text']),
    validate(a) {
      validateDutyMessage(a.text);
      validateDutyMessageAuthor(a.author);
    },
    http: {
      method: 'POST',
      path: '/api/duties/:id/messages',
      status: 201,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: {
      words: 'duty say',
      positionals: ['id', 'text'],
      refFlag: true,
      format: (message, input) => `Message #${message.id} sent to duty ${input.id}\n`,
    },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      return sayToDuty(ctx.config, ctx.store, a.id, a.text, { now: ctx.nowIso, author: a.author });
    },
  },
  {
    name: 'duty.pause',
    mcp: 'duty_pause',
    description: 'Pause a duty.',
    inputSchema: schema({ id: taskId }, ['id']),
    http: { method: 'POST', path: '/api/duties/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'duty pause', positionals: ['id'], format: formatDutyLine },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      return ctx.store.setDutyStatus(a.id, 'paused', ctx.nowIso);
    },
  },
  {
    name: 'duty.resume',
    mcp: 'duty_resume',
    description: 'Resume a duty now.',
    inputSchema: schema({ id: taskId }, ['id']),
    http: { method: 'POST', path: '/api/duties/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'duty resume', positionals: ['id'], format: formatDutyLine },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      return ctx.store.setDutyStatus(a.id, 'active', ctx.nowIso);
    },
  },
  {
    name: 'duty.wake',
    mcp: 'duty_wake',
    description: 'Wake an active duty now, optionally leaving a reason for its next round.',
    inputSchema: schema({ id: taskId, reason: str('Why it is being woken.') }, ['id']),
    validate(a) {
      validateWakeReason(a.reason);
    },
    http: { method: 'POST', path: '/api/duties/:id/wake', input: ([id], _, body) => ({ ...body, id }) },
    cli: { words: 'duty wake', positionals: ['id'], format: formatDutyLine },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      try { return ctx.store.wakeDuty(a.id, validateWakeReason(a.reason), ctx.nowIso); }
      catch (err) { throw conflict(err.message); }
    },
  },
  {
    name: 'duty.remove',
    mcp: 'duty_remove',
    description: 'Remove a duty.',
    inputSchema: schema({ id: taskId }, ['id']),
    http: { method: 'DELETE', path: '/api/duties/:id', input: ([id]) => ({ id }) },
    cli: { words: 'duty rm', positionals: ['id'], format: (removed) => `${removed.id} removed\n` },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      try {
        if (!ctx.store.removeDuty(a.id)) throw notFound(`duty not found: ${a.id}`);
      } catch (err) {
        if (err.status) throw err;
        throw conflict(err.message);
      }
      return { id: a.id, removed: true };
    },
  },
  {
    name: 'duty.run',
    mcp: 'duty_run',
    description: 'Start a detached duty run.',
    inputSchema: schema({ id: taskId, dry_run: bool('Show candidate and prompt only.') }, ['id']),
    http: {
      method: 'POST',
      path: '/api/duties/:id/run',
      status: 202,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: { words: 'duty run', surfaceOnly: true },
    handler(ctx, a) {
      needDuty(ctx.store, a.id);
      if (isLockHeld(path.join(ctx.config.logsDir, 'duties', `${a.id}.lock`))) {
        throw conflict(`duty ${a.id} is already running`);
      }
      const pid = ctx.spawnDuty
        ? ctx.spawnDuty(ctx.config, a.id, a.dry_run === true)
        : detached(ctx.spawn, ['duty', 'run', a.id, ...(a.dry_run ? ['--dry-run'] : [])], ctx.config, ctx.env);
      return { started: true, duty: a.id, pid };
    },
  },
];
