/** Member operations (shared across CLI, MCP, and HTTP). */
import path from 'node:path';

import { TIER_SIZES } from '../config.js';
import {
  memberView, resolveMember, resolveTeam, sayToMember, validateMember, validateMemberRole,
  validateMemberUpdate, validateMessage, validateMessageAfter, validateMessageAuthor,
} from '../recurring.js';
import { isLockHeld } from '../lock.js';
import { PERSONA_MODES } from '../personas.js';
import {
  badRequest, bool, conflict, detached, limit, notFound, nullableStr, num, schema, str, strArray, text,
} from './schema.js';

const memberId = str('Member ID or name.');

function formatMemberLine(m) {
  const tags = [
    ...(m.team_name ? [m.team_name] : []),
    ...(m.lead ? ['lead'] : []),
    ...(m.role ? [`role: ${m.role}`] : []),
  ];
  return `${m.id} ${m.name}${tags.length ? ` (${tags.join(', ')})` : ''}${m.paused_at ? ` paused since ${m.paused_at}` : ''}\n`;
}

function formatMember(view) {
  const local = (value) => (value ? new Date(value).toLocaleString() : 'never');
  const lines = [
    `${view.name} (${view.id})`,
    ...(view.paused_at ? [`paused since ${view.paused_at}`] : []),
    `Team: ${view.team_name ? `${view.team_name} (${view.team_id})` : 'none'}`,
    `Lead: ${view.lead ? 'yes' : 'no'}`,
    `Role: ${view.role ?? 'none'}`,
    `Size: ${view.size ?? 'automatic'}`,
    `Mode: ${view.mode ?? 'automatic'}`,
    'Recurring tasks:',
  ];
  if (!view.tasks.length) lines.push('  none');
  for (const t of view.tasks) {
    lines.push(`  ${t.id} [${t.awaiting_reply ? 'waiting for reply' : t.status}] ${t.title}`);
  }
  lines.push('Recent runs:');
  if (!view.runs.length) lines.push('  none');
  for (const r of view.runs) {
    lines.push(`  #${r.id} ${local(r.started_at)} [${r.kind}/${r.status}] ${r.summary || '(no summary)'}`);
  }
  lines.push('Recent messages:');
  if (!view.messages.length) lines.push('  none');
  for (const m of view.messages) {
    lines.push(`  ${local(m.at)} ${m.direction} ${m.kind} [${m.origin}]${m.author ? ` [${m.author}]` : ''}: ${m.text}`);
  }
  if (view.proposals?.length) {
    lines.push('Pending role proposals:');
    for (const p of view.proposals) lines.push(`  #${p.id} ${p.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatMessages(messages) {
  return `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind} [${m.origin}]${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`;
}

function needMember(db, ref) {
  try { return resolveMember(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needTeam(db, ref) {
  try { return resolveTeam(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function checkRole(config, member) {
  try { validateMemberRole(config, member); }
  catch (err) { throw badRequest(err.message); }
}

export const MEMBER_OPERATIONS = [
  {
    name: 'member.add',
    mcp: 'member_add',
    group: 'member',
    description: 'Create a persistent member.',
    inputSchema: schema({
      name: text,
      team: str('Team ID or name.'),
      role: str('Persona name.'),
      lead: bool('Whether this member is the team lead (at most one per team).'),
      size: str('Model tier override.', { enum: TIER_SIZES }),
      mode: str('Mode override.', { enum: PERSONA_MODES }),
      approval: strArray('Tool/command patterns requiring operator approval (e.g. Bash(git push:*)).'),
    }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate: (a) => { validateMember(a); },
    http: { method: 'POST', path: '/api/members', status: 201 },
    cli: { words: 'member add', positionals: ['name'], format: formatMemberLine },
    handler(ctx, a) {
      const member = validateMember(a);
      checkRole(ctx.config, member);
      const team_id = member.team !== null ? needTeam(ctx.store, member.team).id : null;
      if (member.lead && !team_id) throw badRequest('a lead member must belong to a team');
      try {
        return ctx.store.createMember({
          name: member.name, team_id, role: member.role, lead: member.lead, size: member.size, mode: member.mode, approval: member.approval,
        }, ctx.nowIso);
      } catch (err) {
        if (/already exists|already has a lead/.test(err.message)) throw conflict(err.message);
        throw err;
      }
    },
  },
  {
    name: 'member.list',
    mcp: 'member_list',
    group: 'member',
    view: 'list',
    description: 'List members.',
    inputSchema: schema({
      team: str('Filter by team ID or name.'),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/members' },
    cli: {
      words: 'member list',
      positionals: [],
      format: (members) => (members.length ? members.map(formatMemberLine).join('') : 'No members.\n'),
    },
    handler(ctx, a) {
      const teamId = a.team !== undefined ? needTeam(ctx.store, a.team).id : null;
      return ctx.store.listMembers({ teamId });
    },
  },
  {
    name: 'member.show',
    mcp: 'member_show',
    group: 'member',
    view: 'detail',
    description: 'Show a member with recurring tasks, recent runs, and recent messages.',
    inputSchema: schema({ id: memberId }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/members/:id', input: ([id]) => ({ id }) },
    cli: { words: 'member show', positionals: ['id'], format: formatMember },
    handler(ctx, a) {
      const view = memberView(ctx.store, a.id);
      if (!view) throw notFound(`member not found: ${a.id}`);
      return view;
    },
  },
  {
    name: 'member.update',
    mcp: 'member_update',
    group: 'member',
    description: 'Update member fields; pass null to clear team, role, size, or mode.',
    inputSchema: schema({
      id: memberId,
      name: text,
      team: nullableStr('Team ID or name, or null to unassign.'),
      role: nullableStr('Persona name, or null to clear.'),
      lead: bool('Whether this member is the team lead.'),
      size: nullableStr('Model tier override, or null to clear.', { enum: [...TIER_SIZES, null] }),
      mode: nullableStr('Mode override, or null to clear.', { enum: [...PERSONA_MODES, null] }),
      approval: strArray('Tool/command patterns requiring operator approval.'),
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) {
      const { id: _id, ...rawChanges } = a;
      validateMemberUpdate(rawChanges);
    },
    http: { method: 'PATCH', path: '/api/members/:id', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'member update',
      positionals: ['id'],
      clearFlags: {
        'no-team': 'team',
        'no-role': 'role',
        'no-size': 'size',
        'no-mode': 'mode',
      },
      boolPairs: { lead: ['lead', 'no-lead'] },
      format: formatMemberLine,
    },
    handler(ctx, a) {
      const existing = needMember(ctx.store, a.id);
      const { id: _id, ...rawChanges } = a;
      const changes = validateMemberUpdate(rawChanges);
      if (changes.team !== undefined) {
        changes.team_id = changes.team === null ? null : needTeam(ctx.store, changes.team).id;
        delete changes.team;
      }
      if (changes.role !== undefined || changes.mode !== undefined) {
        checkRole(ctx.config, { ...existing, ...changes });
      }
      try { return ctx.store.updateMember(existing.id, changes, ctx.nowIso); }
      catch (err) {
        if (/already exists|already has a lead/.test(err.message)) throw conflict(err.message);
        if (/must belong to a team/.test(err.message)) throw badRequest(err.message);
        throw err;
      }
    },
  },
  {
    name: 'member.remove',
    mcp: 'member_remove',
    group: 'member',
    description: 'Remove a member.',
    inputSchema: schema({ id: memberId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: { method: 'DELETE', path: '/api/members/:id', input: ([id]) => ({ id }) },
    cli: { words: 'member rm', positionals: ['id'], format: (removed) => `${removed.id} removed\n` },
    handler(ctx, a) {
      const removed = ctx.store.removeMember(a.id);
      if (!removed) throw notFound(`member not found: ${a.id}`);
      return { id: removed.id, name: removed.name, removed: true };
    },
  },
  {
    name: 'member.pause',
    mcp: 'member_pause',
    group: 'member',
    description: 'Pause a member and its automatic shifts and recurring tasks.',
    inputSchema: schema({ id: memberId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/members/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'member pause', positionals: ['id'], format: formatMemberLine },
    handler: (ctx, a) => ctx.store.setMemberPaused(needMember(ctx.store, a.id).id, true, ctx.nowIso),
  },
  {
    name: 'member.resume',
    mcp: 'member_resume',
    group: 'member',
    description: 'Resume a member.',
    inputSchema: schema({ id: memberId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/members/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'member resume', positionals: ['id'], format: formatMemberLine },
    handler: (ctx, a) => ctx.store.setMemberPaused(needMember(ctx.store, a.id).id, false, ctx.nowIso),
  },
  {
    name: 'member.say',
    scheduleAfterWrite: true,
    mcp: 'member_say',
    group: 'member',
    description: 'Deliver a message to a member inbox, or to the team thread when addressing its lead.',
    inputSchema: schema({
      id: memberId,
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
      path: '/api/members/:id/messages',
      status: 201,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: {
      words: 'member say',
      positionals: ['id', 'text'],
      format: (message, input, ctx) => {
        const member = ctx?.store?.getMember(input.id);
        return `Message #${message.id} sent to member ${member?.name ?? input.id}\n`;
      },
    },
    handler(ctx, a) {
      const member = needMember(ctx.store, a.id);
      const author = a.author ?? (ctx.actor?.authenticated ? ctx.actor.name : undefined);
      return sayToMember(ctx.config, ctx.store, member.id, a.text, { now: ctx.nowIso, author, env: ctx.env });
    },
  },
  {
    name: 'member.messages',
    mcp: 'member_messages',
    group: 'member',
    view: 'list',
    description: 'List a member mailbox.',
    inputSchema: schema({
      id: memberId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      if (a.after !== undefined) validateMessageAfter(a.after);
    },
    http: { method: 'GET', path: '/api/members/:id/messages', pathParams: ['id'] },
    cli: { words: 'member messages', positionals: ['id'], format: formatMessages },
    handler(ctx, a) {
      const member = needMember(ctx.store, a.id);
      return ctx.store.listMessages('member', member.id, {
        limit: a.limit ?? 50,
        after: validateMessageAfter(a.after),
        conversationOnly: true,
      });
    },
  },
  {
    name: 'member.run',
    scheduleAfterWrite: true,
    mcp: 'member_run',
    group: 'member',
    description: 'Start a detached member shift.',
    inputSchema: schema({ id: memberId, dry_run: bool('Show candidate and prompt only.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: {
      method: 'POST',
      path: '/api/members/:id/run',
      status: 202,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: { words: 'member run', surfaceOnly: true },
    handler(ctx, a) {
      const member = needMember(ctx.store, a.id);
      if (isLockHeld(path.join(ctx.config.logsDir, 'members', `${member.id}.lock`))) {
        throw conflict(`member ${member.name} is already running`);
      }
      const pid = ctx.spawnMember
        ? ctx.spawnMember(ctx.config, member.name, a.dry_run === true)
        : detached(ctx.spawn, ['member', 'run', member.name, ...(a.dry_run ? ['--dry-run'] : [])], ctx.config, ctx.env);
      return { started: true, member: member.id, pid };
    },
  },
];
