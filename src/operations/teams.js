/** Team operations (shared across CLI, MCP, and HTTP). */
import path from 'node:path';

import {
  resolveTeam, sayToTeam, teamView, validateDutyMessage, validateDutyMessageAfter, validateDutyMessageAuthor,
  validateMemberRole, validateTeam, validateTeamUpdate,
} from '../duties.js';
import { isLockHeld } from '../lock.js';
import {
  badRequest, bool, conflict, detached, limit, notFound, nullableStr, num, schema, str, text,
} from './schema.js';

const teamId = str('Team ID or name.');

function formatTeam(view) {
  const local = (value) => (value ? new Date(value).toLocaleString() : 'never');
  const lines = [
    `${view.name} (${view.id})`,
    ...(view.paused_at ? [`paused since ${view.paused_at}`] : []),
    `Goal: ${view.goal || 'none'}`,
    `Lead: ${view.lead ? `${view.lead.name} (${view.lead.role ?? 'no role'})` : 'none'}`,
    `Brief: ${view.brief_at ? `${view.brief_at} (last: ${view.last_brief_on ?? 'never'})` : 'off'}`,
    'Rules:',
    ...(view.rules.trim() ? view.rules.trim().split(/\r?\n/).map((line) => `  ${line}`) : ['  none']),
    'Members:',
  ];
  if (!view.members.length) lines.push('  none');
  for (const m of view.members) {
    const tags = [...(m.lead ? ['lead'] : []), `role: ${m.role ?? 'none'}`, m.paused_at ? 'paused' : 'active'];
    const last = m.last_run ? `[${m.last_run.status}] ${m.last_run.summary || '(no summary)'}` : 'no runs';
    lines.push(`  ${m.id} ${m.name} [${tags.join(', ')}] (last: ${last})`);
  }
  lines.push('Responsibilities:');
  if (!view.responsibilities.length) lines.push('  none');
  for (const r of view.responsibilities) {
    const state = r.awaiting_reply ? 'waiting for reply' : r.status;
    const last = r.last_run ? `[${r.last_run.status}] ${r.last_run.summary || '(no summary)'}` : 'no runs';
    lines.push(`  ${r.id} [${state}] ${r.title} (next: ${local(r.next_check_at)}, last: ${last})`);
    if (r.waiting_question) lines.push(`    Waiting: ${r.waiting_question.text}`);
  }
  lines.push('Watches:');
  if (!view.watches.length) lines.push('  none');
  for (const w of view.watches) {
    lines.push(`  ${w.id} [${w.status}] ${w.name} (every ${w.every_minutes} min, last change: ${local(w.last_change_at)}, last error: ${w.last_error ?? 'none'})`);
  }
  lines.push('Recent messages:');
  if (!view.messages.length) lines.push('  none');
  for (const m of view.messages) {
    lines.push(`  ${local(m.at)} ${m.direction} ${m.kind}${m.author ? ` [${m.author}]` : ''}: ${m.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTeamLine(t) {
  return `${t.id} ${t.name}${t.lead ? ` (lead: ${t.lead.name})` : ''}${t.paused_at ? ` paused since ${t.paused_at}` : ''}\n`;
}

function formatMessages(messages) {
  return `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind}${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`;
}

function checkLeadRole(config, role) {
  try { validateMemberRole(config, { role }); }
  catch (err) { throw badRequest(err.message); }
}

function needTeam(db, ref) {
  try { return resolveTeam(db, ref); }
  catch (err) { throw notFound(err.message); }
}

export const TEAM_OPERATIONS = [
  {
    name: 'team.add',
    mcp: 'team_add',
    description: 'Create a team and its lead member.',
    inputSchema: schema({
      name: text,
      goal: str('Team goal.'),
      lead: str('Lead member name (defaults to the team name).'),
      lead_role: str('Lead member role (persona name).'),
      brief_at: str('Daily brief local time as HH:MM.'),
      rules: str('Team rules text.'),
    }, ['name']),
    validate: (a) => { validateTeam(a); },
    http: { method: 'POST', path: '/api/teams', status: 201 },
    cli: { words: 'team add', positionals: ['name'], format: formatTeamLine },
    handler(ctx, a) {
      const team = validateTeam(a);
      checkLeadRole(ctx.config, team.lead_role);
      try { return ctx.store.createTeam(team, ctx.nowIso); }
      catch (err) { throw /already exists/.test(err.message) ? conflict(err.message) : err; }
    },
  },
  {
    name: 'team.list',
    mcp: 'team_list',
    description: 'List teams.',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/teams' },
    cli: {
      words: 'team list',
      positionals: [],
      format: (teams) => `${teams.map((t) => `${t.id} ${t.name}${t.lead ? ` (lead: ${t.lead.name}${t.brief_at ? `, brief ${t.brief_at}` : ''})` : t.brief_at ? ` (brief ${t.brief_at})` : ''}${t.paused_at ? ` paused since ${t.paused_at}` : ''}`).join('\n')}\n`,
    },
    handler: (ctx) => ctx.store.listTeams(),
  },
  {
    name: 'team.show',
    mcp: 'team_show',
    description: 'Show a team activity view with members, responsibilities, and recent messages.',
    inputSchema: schema({ id: teamId }, ['id']),
    http: { method: 'GET', path: '/api/teams/:id', input: ([id]) => ({ id }) },
    cli: { words: 'team show', positionals: ['id'], format: formatTeam },
    handler(ctx, a) {
      const team = teamView(ctx.store, a.id);
      if (!team) throw notFound(`team not found: ${a.id}`);
      return team;
    },
  },
  {
    name: 'team.pause',
    mcp: 'team_pause',
    description: 'Pause a team and its automatic work.',
    inputSchema: schema({ id: teamId }, ['id']),
    http: { method: 'POST', path: '/api/teams/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'team pause', positionals: ['id'], format: formatTeamLine },
    handler: (ctx, a) => ctx.store.setTeamPaused(needTeam(ctx.store, a.id).id, true, ctx.nowIso),
  },
  {
    name: 'team.resume',
    mcp: 'team_resume',
    description: 'Resume a team and its automatic work.',
    inputSchema: schema({ id: teamId }, ['id']),
    http: { method: 'POST', path: '/api/teams/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'team resume', positionals: ['id'], format: formatTeamLine },
    handler: (ctx, a) => ctx.store.setTeamPaused(needTeam(ctx.store, a.id).id, false, ctx.nowIso),
  },
  {
    name: 'team.update',
    mcp: 'team_update',
    description: 'Update team fields; pass null to clear goal, brief_at, or rules.',
    inputSchema: schema({
      id: teamId,
      name: text,
      goal: nullableStr('Team goal, or null to clear.'),
      brief_at: nullableStr('Daily brief local time as HH:MM, or null to clear.'),
      rules: nullableStr('Team rules text, or null to clear.'),
    }, ['id']),
    validate(a) {
      const { id: _id, ...rawChanges } = a;
      validateTeamUpdate(rawChanges);
    },
    http: { method: 'PATCH', path: '/api/teams/:id', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'team update',
      positionals: ['id'],
      clearFlags: {
        'no-goal': 'goal',
        'no-brief': 'brief_at',
        'no-rules': 'rules',
      },
      format: formatTeamLine,
    },
    handler(ctx, a) {
      const existing = needTeam(ctx.store, a.id);
      const { id: _id, ...rawChanges } = a;
      const changes = validateTeamUpdate(rawChanges);
      try { return ctx.store.updateTeam(existing.id, changes, ctx.nowIso); }
      catch (err) { throw /already exists/.test(err.message) ? conflict(err.message) : err; }
    },
  },
  {
    name: 'team.remove',
    mcp: 'team_remove',
    description: 'Remove a team (refuses while it owns active responsibilities unless with_duties is true).',
    inputSchema: schema({
      id: teamId,
      with_duties: bool('Also remove all responsibilities owned by this team.'),
    }, ['id']),
    http: {
      method: 'DELETE',
      path: '/api/teams/:id',
      input: ([id], query, body) => ({
        id,
        with_duties: query.get('with_duties') === 'true' || query.get('with_duties') === '1' || body.with_duties === true,
      }),
    },
    cli: {
      words: 'team rm',
      positionals: ['id'],
      format: (removed) => `${removed.id} removed\n`,
    },
    handler(ctx, a) {
      let removed;
      try { removed = ctx.store.removeTeam(a.id, { withDuties: a.with_duties === true }); }
      catch (err) { throw conflict(err.message); }
      if (!removed) throw notFound(`team not found: ${a.id}`);
      return { id: removed.id, name: removed.name, removed: true };
    },
  },
  {
    name: 'team.say',
    mcp: 'team_say',
    description: 'Send a message to a team and trigger an immediate turn.',
    inputSchema: schema({
      id: teamId,
      text,
      author: str('Message author, at most 80 characters.'),
    }, ['id', 'text']),
    validate(a) {
      validateDutyMessage(a.text);
      validateDutyMessageAuthor(a.author);
    },
    http: {
      method: 'POST',
      path: '/api/teams/:id/messages',
      status: 201,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: {
      words: 'team say',
      positionals: ['id', 'text'],
      format: (message, input, ctx) => {
        const team = ctx?.store?.getTeam(input.id);
        return `Message #${message.id} sent to team ${team?.name ?? input.id}\n`;
      },
    },
    handler(ctx, a) {
      const team = needTeam(ctx.store, a.id);
      return sayToTeam(ctx.config, ctx.store, team.id, a.text, {
        now: ctx.nowIso, author: a.author, spawnTeam: ctx.spawnTeam, spawn: ctx.spawn, env: ctx.env, lock: ctx.lock,
      });
    },
  },
  {
    name: 'team.messages',
    mcp: 'team_messages',
    description: 'List a team conversation.',
    inputSchema: schema({
      id: teamId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    validate(a) {
      if (a.after !== undefined) validateDutyMessageAfter(a.after);
    },
    http: {
      method: 'GET',
      path: '/api/teams/:id/messages',
      pathParams: ['id'],
    },
    cli: {
      words: 'team messages',
      positionals: ['id'],
      format: formatMessages,
    },
    handler(ctx, a) {
      const team = needTeam(ctx.store, a.id);
      return ctx.store.listMessages('team', team.id, {
        limit: a.limit ?? 50,
        after: validateDutyMessageAfter(a.after),
        conversationOnly: true,
      });
    },
  },
  {
    name: 'team.run',
    mcp: 'team_run',
    description: 'Start a detached team round.',
    inputSchema: schema({ id: teamId, dry_run: bool('Show candidate and prompt only.') }, ['id']),
    http: {
      method: 'POST',
      path: '/api/teams/:id/run',
      status: 202,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: { words: 'team run', surfaceOnly: true },
    handler(ctx, a) {
      const team = needTeam(ctx.store, a.id);
      if (isLockHeld(path.join(ctx.config.logsDir, 'teams', `${team.id}.lock`))) {
        throw conflict(`team ${team.id} is already running`);
      }
      const pid = ctx.spawnTeam
        ? ctx.spawnTeam(ctx.config, team.id, a.dry_run === true)
        : detached(ctx.spawn, ['team', 'run', team.id, ...(a.dry_run ? ['--dry-run'] : [])], ctx.config, ctx.env);
      return { started: true, team: team.id, pid };
    },
  },
];
