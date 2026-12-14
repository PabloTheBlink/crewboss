/** Team operations (shared across CLI, MCP, and HTTP). */
import path from 'node:path';

import { exportTeam, importTeam } from '../export.js';
import {
  resolveTeam, sayToTeam, teamOverview, teamView, validateMemberRole, validateMessage, validateMessageAfter,
  validateMessageAuthor, validateTeam, validateTeamUpdate,
} from '../recurring.js';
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
  lines.push('Recurring tasks:');
  if (!view.tasks.length) lines.push('  none');
  for (const r of view.tasks) {
    const state = r.awaiting_reply ? 'waiting for reply' : r.status;
    const last = r.last_run ? `[${r.last_run.status}] ${r.last_run.summary || '(no summary)'}` : 'no runs';
    lines.push(`  ${r.id} [${state}] ${r.title} (next: ${local(r.next_check_at)}, last: ${last})`);
    if (r.waiting_question) lines.push(`    Waiting: ${r.waiting_question.text}`);
  }
  lines.push('Watches:');
  if (!view.watches.length) lines.push('  none');
  for (const w of view.watches) {
    lines.push(`  ${w.id} [${w.status}]${w.metric ? ' [metric]' : ''} ${w.name} (every ${w.every_minutes} min, last change: ${local(w.last_change_at)}, last error: ${w.last_error ?? 'none'})`);
    if (w.metric) lines.push(`    latest: ${w.last_output ?? 'none yet'}; previous: ${w.previous_output ?? 'none'}`);
  }
  if (view.proposals?.length) {
    lines.push('Pending role proposals:');
    for (const p of view.proposals) lines.push(`  #${p.id} ${p.member_name ?? p.member_id}: ${p.text.slice(0, 100)}`);
  }
  lines.push('Recent messages:');
  if (!view.messages.length) lines.push('  none');
  for (const m of view.messages) {
    lines.push(`  ${local(m.at)} ${m.direction} ${m.kind} [${m.origin}]${m.author ? ` [${m.author}]` : ''}: ${m.text}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatTeamLine(t) {
  return `${t.id} ${t.name}${t.lead ? ` (lead: ${t.lead.name})` : ''}${t.paused_at ? ` paused since ${t.paused_at}` : ''}\n`;
}

function formatTeamOverview(ov) {
  const lines = [
    `${ov.name} (${ov.id})${ov.paused ? ' [paused]' : ''}${ov.is_coordinator ? ' [coordinator]' : ''}`,
    `Goal: ${ov.goal || 'none'}`,
    ov.metric
      ? `Metric (${ov.metric.name}): ${ov.metric.latest ?? 'none'} (previous: ${ov.metric.previous ?? 'none'})`
      : 'Metric: none',
    `Working: ${ov.working.count} (${ov.working.rounds.length} rounds, ${ov.working.agents.length} agents)`,
    'Members today:',
  ];
  if (!ov.members.length) lines.push('  none');
  for (const m of ov.members) {
    const work = m.today.map((r) => r.summary || r.task || r.status).filter(Boolean).join('; ');
    lines.push(`  ${m.name}${m.lead ? ' (lead)' : ''}: ${work || 'no completed work today'}`);
  }
  if (ov.questions.length) {
    lines.push('Pending questions:');
    for (const q of ov.questions) lines.push(`  ${q.task ? `${q.task}: ` : ''}${q.text}`);
  }
  if (ov.proposals.length) {
    lines.push('Pending role proposals:');
    for (const p of ov.proposals) lines.push(`  #${p.id} ${p.member_name ?? p.member_id}: ${p.text.slice(0, 100)}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatMessages(messages) {
  return `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind} [${m.origin}]${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`;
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
    group: 'team',
    description: 'Create a team and its lead member.',
    inputSchema: schema({
      name: text,
      goal: str('Team goal.'),
      lead: str('Lead member name (defaults to the team name).'),
      lead_role: str('Lead member role (persona name).'),
      brief_at: str('Daily brief local time as HH:MM.'),
      rules: str('Team rules text.'),
    }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    group: 'team',
    view: 'list',
    description: 'List teams.',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
    group: 'team',
    view: 'detail',
    description: 'Show a team activity view with members, recurring tasks, and recent messages.',
    inputSchema: schema({ id: teamId }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/teams/:id', input: ([id]) => ({ id }) },
    cli: { words: 'team show', positionals: ['id'], format: formatTeam },
    handler(ctx, a) {
      const team = teamView(ctx.store, a.id);
      if (!team) throw notFound(`team not found: ${a.id}`);
      return team;
    },
  },
  {
    name: 'team.overview',
    mcp: 'team_overview',
    group: 'team',
    view: 'detail',
    description: 'Show a team conversation header: goal, metric, members completed work today, pending questions, pending role proposals, and running rounds/agents.',
    inputSchema: schema({ id: teamId }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/teams/:id/overview', input: ([id]) => ({ id }) },
    cli: { words: 'team overview', positionals: ['id'], format: formatTeamOverview },
    handler(ctx, a) {
      const now = ctx.clock ? new Date(ctx.clock()) : new Date();
      const overview = teamOverview(ctx.store, ctx.config, a.id, { now });
      if (!overview) throw notFound(`team not found: ${a.id}`);
      return overview;
    },
  },
  {
    name: 'team.pause',
    mcp: 'team_pause',
    group: 'team',
    description: 'Pause a team and its automatic work.',
    inputSchema: schema({ id: teamId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/teams/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'team pause', positionals: ['id'], format: formatTeamLine },
    handler: (ctx, a) => ctx.store.setTeamPaused(needTeam(ctx.store, a.id).id, true, ctx.nowIso),
  },
  {
    name: 'team.resume',
    mcp: 'team_resume',
    group: 'team',
    description: 'Resume a team and its automatic work.',
    inputSchema: schema({ id: teamId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/teams/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'team resume', positionals: ['id'], format: formatTeamLine },
    handler: (ctx, a) => ctx.store.setTeamPaused(needTeam(ctx.store, a.id).id, false, ctx.nowIso),
  },
  {
    name: 'team.update',
    mcp: 'team_update',
    group: 'team',
    description: 'Update team fields; pass null to clear goal, brief_at, or rules.',
    inputSchema: schema({
      id: teamId,
      name: text,
      goal: nullableStr('Team goal, or null to clear.'),
      brief_at: nullableStr('Daily brief local time as HH:MM, or null to clear.'),
      rules: nullableStr('Team rules text, or null to clear.'),
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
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
    group: 'team',
    description: 'Remove a team (refuses while it owns active recurring tasks unless with_tasks is true).',
    inputSchema: schema({
      id: teamId,
      with_tasks: bool('Also remove all recurring tasks owned by members of this team.'),
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'DELETE',
      path: '/api/teams/:id',
      input: ([id], query, body) => ({
        id,
        with_tasks: query.get('with_tasks') === 'true' || query.get('with_tasks') === '1' || body.with_tasks === true,
      }),
    },
    cli: {
      words: 'team rm',
      positionals: ['id'],
      format: (removed) => `${removed.id} removed\n`,
    },
    handler(ctx, a) {
      let removed;
      try { removed = ctx.store.removeTeam(a.id, { withTasks: a.with_tasks === true }); }
      catch (err) { throw conflict(err.message); }
      if (!removed) throw notFound(`team not found: ${a.id}`);
      return { id: removed.id, name: removed.name, removed: true };
    },
  },
  {
    name: 'team.say',
    scheduleAfterWrite: true,
    mcp: 'team_say',
    group: 'team',
    description: 'Send a message to a team and trigger an immediate turn.',
    inputSchema: schema({
      id: teamId,
      text,
      author: str('Message author, at most 80 characters.'),
    }, ['id', 'text']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    validate(a) {
      validateMessage(a.text);
      validateMessageAuthor(a.author);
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
      const author = a.author ?? (ctx.actor?.authenticated ? ctx.actor.name : undefined);
      return sayToTeam(ctx.config, ctx.store, team.id, a.text, {
        now: ctx.nowIso, author, spawnTeam: ctx.spawnTeam, spawn: ctx.spawn, env: ctx.env, lock: ctx.lock,
      });
    },
  },
  {
    name: 'team.messages',
    mcp: 'team_messages',
    group: 'team',
    view: 'list',
    description: 'List a team conversation.',
    inputSchema: schema({
      id: teamId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    validate(a) {
      if (a.after !== undefined) validateMessageAfter(a.after);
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
        after: validateMessageAfter(a.after),
        conversationOnly: true,
      });
    },
  },
  {
    name: 'team.run',
    scheduleAfterWrite: true,
    mcp: 'team_run',
    group: 'team',
    description: 'Start a detached team round.',
    inputSchema: schema({ id: teamId, dry_run: bool('Show candidate and prompt only.') }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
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
  {
    name: 'team.export',
    mcp: 'team_export',
    group: 'team',
    description: 'Export a team (members, roles, skills, recurring tasks, watches, optional memory) to a mod-format folder.',
    inputSchema: schema({
      id: teamId,
      dir: str('Target folder, relative to the workspace root (default exports/<team-slug>).'),
      with_memory: bool('Also export team and member memory notes.'),
    }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/teams/:id/export', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'team export',
      positionals: ['id'],
      format: (result) => `Exported team ${result.team} to ${result.dir} (${result.members} members${result.skills ? `, ${result.skills} skills` : ''}, ${result.tasks} tasks, ${result.watches} watches${result.memoryNotes ? `, ${result.memoryNotes} memory notes` : ''}).\n`,
    },
    handler(ctx, a) {
      const team = needTeam(ctx.store, a.id);
      try { return exportTeam(ctx.config, ctx.store, team, { dir: a.dir ?? null, withMemory: a.with_memory === true }); }
      catch (err) { throw conflict(err.message); }
    },
  },
  {
    name: 'team.import',
    mcp: 'team_import',
    group: 'team',
    description: 'Import a team (members, roles, skills, recurring tasks, watches, optional memory) from an exported folder.',
    inputSchema: schema({
      dir: text,
      rename: bool('Import under a new name if a team with the same name already exists.'),
    }, ['dir']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    http: { method: 'POST', path: '/api/teams/import' },
    cli: {
      words: 'team import',
      positionals: ['dir'],
      format: (result) => `Imported team ${result.team.name} (${result.members} members${result.skills ? `, ${result.skills} skills` : ''}, ${result.tasks} tasks, ${result.watches} watches${result.memoryNotes ? `, ${result.memoryNotes} memory notes` : ''}).\n`,
    },
    handler(ctx, a) {
      try { return importTeam(ctx.config, ctx.store, a.dir, { rename: a.rename === true, now: ctx.nowIso }); }
      catch (err) { throw /already exists/.test(err.message) ? conflict(err.message) : badRequest(err.message); }
    },
  },
];
