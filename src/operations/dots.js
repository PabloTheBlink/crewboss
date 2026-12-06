/** Personal assistant dot operations. */
import { TIER_SIZES } from '../config.js';
import {
  dotView, resolveDot, sayToDuty, validateDot, validateDotPersona, validateDotUpdate,
  validateDutyMessage, validateDutyMessageAfter, validateDutyMessageAuthor,
} from '../duties.js';
import { PERSONA_MODES } from '../personas.js';
import {
  badRequest, bool, conflict, limit, notFound, nullableStr, num, schema, str, text,
} from './schema.js';

const dotId = str('Dot ID or name.');

function formatDot(view) {
  const local = (value) => (value ? new Date(value).toLocaleString() : 'never');
  const lines = [
    `${view.name} (${view.id})`,
    ...(view.paused_at ? [`paused since ${view.paused_at}`] : []),
    `Mode: ${view.mode}`,
    `Size: ${view.size ?? 'automatic'}`,
    `Persona: ${view.persona ?? 'none'}`,
    `Brief: ${view.brief_at ? `${view.brief_at} (last: ${view.last_brief_on ?? 'never'})` : 'off'}`,
    'Rules:',
    ...(view.rules.trim() ? view.rules.trim().split(/\r?\n/).map((line) => `  ${line}`) : ['  none']),
    'Responsibilities:',
  ];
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

function formatDotLine(d) {
  return `${d.id} ${d.name} (${d.mode})${d.paused_at ? ` paused since ${d.paused_at}` : ''}\n`;
}

function formatMessages(messages) {
  return `${messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind}${m.author ? ` [${m.author}]` : ''}: ${m.text}`).join('\n')}\n`;
}

function checkDotPersona(config, dot) {
  try { validateDotPersona(config, dot); }
  catch (err) { throw badRequest(err.message); }
}

function needDot(db, ref) {
  try { return resolveDot(db, ref); }
  catch (err) { throw notFound(err.message); }
}

export const DOT_OPERATIONS = [
  {
    name: 'dot.add',
    mcp: 'dot_add',
    description: 'Create a personal assistant dot and its home conversation.',
    inputSchema: schema({
      name: text,
      persona: text,
      size: str('Tier.', { enum: TIER_SIZES }),
      mode: str('Mode.', { enum: PERSONA_MODES }),
      brief_at: str('Daily brief local time as HH:MM.'),
      rules: str('Dot rules text.'),
    }, ['name']),
    validate: (a) => { validateDot(a); },
    http: { method: 'POST', path: '/api/dots', status: 201 },
    cli: { words: 'dot add', positionals: ['name'], format: formatDotLine },
    handler(ctx, a) {
      const dot = validateDot(a);
      checkDotPersona(ctx.config, dot);
      try { return ctx.store.createDot(dot, ctx.nowIso); }
      catch (err) { throw /already exists/.test(err.message) ? conflict(err.message) : err; }
    },
  },
  {
    name: 'dot.list',
    mcp: 'dot_list',
    description: 'List dots.',
    inputSchema: schema({}),
    http: { method: 'GET', path: '/api/dots' },
    cli: {
      words: 'dot list',
      positionals: [],
      format: (dots) => `${dots.map((d) => `${d.id} ${d.name} (${d.mode}${d.brief_at ? `, brief ${d.brief_at}` : ''})${d.paused_at ? ` paused since ${d.paused_at}` : ''}`).join('\n')}\n`,
    },
    handler: (ctx) => ctx.store.listDots(),
  },
  {
    name: 'dot.show',
    mcp: 'dot_show',
    description: 'Show a dot activity view with responsibilities and recent messages.',
    inputSchema: schema({ id: dotId }, ['id']),
    http: { method: 'GET', path: '/api/dots/:id', input: ([id]) => ({ id }) },
    cli: { words: 'dot show', positionals: ['id'], format: formatDot },
    handler(ctx, a) {
      const dot = dotView(ctx.store, a.id);
      if (!dot) throw notFound(`dot not found: ${a.id}`);
      return dot;
    },
  },
  {
    name: 'dot.pause',
    mcp: 'dot_pause',
    description: 'Pause a dot and its automatic work.',
    inputSchema: schema({ id: dotId }, ['id']),
    http: { method: 'POST', path: '/api/dots/:id/pause', input: ([id]) => ({ id }) },
    cli: { words: 'dot pause', positionals: ['id'], format: formatDotLine },
    handler: (ctx, a) => ctx.store.setDotPaused(needDot(ctx.store, a.id).id, true, ctx.nowIso),
  },
  {
    name: 'dot.resume',
    mcp: 'dot_resume',
    description: 'Resume a dot and its automatic work.',
    inputSchema: schema({ id: dotId }, ['id']),
    http: { method: 'POST', path: '/api/dots/:id/resume', input: ([id]) => ({ id }) },
    cli: { words: 'dot resume', positionals: ['id'], format: formatDotLine },
    handler: (ctx, a) => ctx.store.setDotPaused(needDot(ctx.store, a.id).id, false, ctx.nowIso),
  },
  {
    name: 'dot.update',
    mcp: 'dot_update',
    description: 'Update dot fields; pass null to clear persona, size, brief_at, or rules.',
    inputSchema: schema({
      id: dotId,
      name: text,
      persona: nullableStr('Persona name, or null to clear.'),
      size: nullableStr('Tier, or null to inherit.', { enum: [...TIER_SIZES, null] }),
      mode: str('Mode.', { enum: PERSONA_MODES }),
      brief_at: nullableStr('Daily brief local time as HH:MM, or null to clear.'),
      rules: nullableStr('Dot rules text, or null to clear.'),
    }, ['id']),
    validate(a) {
      const { id: _id, ...rawChanges } = a;
      validateDotUpdate(rawChanges);
    },
    http: { method: 'PATCH', path: '/api/dots/:id', input: ([id], _, body) => ({ ...body, id }) },
    cli: {
      words: 'dot update',
      positionals: ['id'],
      clearFlags: { 'no-persona': 'persona', 'no-size': 'size', 'no-brief': 'brief_at', 'no-rules': 'rules' },
      format: formatDotLine,
    },
    handler(ctx, a) {
      const existing = needDot(ctx.store, a.id);
      const { id: _id, ...rawChanges } = a;
      const changes = validateDotUpdate(rawChanges);
      if (changes.persona !== undefined || changes.mode !== undefined) {
        checkDotPersona(ctx.config, { ...existing, ...changes });
      }
      try { return ctx.store.updateDot(existing.id, changes, ctx.nowIso); }
      catch (err) { throw /already exists/.test(err.message) ? conflict(err.message) : err; }
    },
  },
  {
    name: 'dot.remove',
    mcp: 'dot_remove',
    description: 'Remove a dot (refuses while it owns active responsibilities unless with_duties is true).',
    inputSchema: schema({
      id: dotId,
      with_duties: bool('Also remove all responsibilities owned by this dot.'),
    }, ['id']),
    http: {
      method: 'DELETE',
      path: '/api/dots/:id',
      input: ([id], query, body) => ({
        id,
        with_duties: query.get('with_duties') === 'true' || query.get('with_duties') === '1' || body.with_duties === true,
      }),
    },
    cli: {
      words: 'dot rm',
      positionals: ['id'],
      format: (removed) => `${removed.id} removed\n`,
    },
    handler(ctx, a) {
      let removed;
      try { removed = ctx.store.removeDot(a.id, { withDuties: a.with_duties === true }); }
      catch (err) { throw conflict(err.message); }
      if (!removed) throw notFound(`dot not found: ${a.id}`);
      return { id: removed.id, name: removed.name, removed: true };
    },
  },
  {
    name: 'dot.say',
    mcp: 'dot_say',
    description: 'Send a message to a dot and trigger an immediate turn.',
    inputSchema: schema({
      id: dotId,
      text,
      author: str('Message author, at most 80 characters.'),
    }, ['id', 'text']),
    validate(a) {
      validateDutyMessage(a.text);
      validateDutyMessageAuthor(a.author);
    },
    http: {
      method: 'POST',
      path: '/api/dots/:id/messages',
      status: 201,
      input: ([id], _, body) => ({ ...body, id }),
    },
    cli: {
      words: 'dot say',
      positionals: ['id', 'text'],
      format: (message, input, ctx) => {
        const dot = ctx?.store?.getDot(input.id);
        return `Message #${message.id} sent to dot ${dot?.name ?? input.id}\n`;
      },
    },
    handler(ctx, a) {
      const dot = needDot(ctx.store, a.id);
      return sayToDuty(ctx.config, ctx.store, dot.home_duty_id, a.text, {
        now: ctx.nowIso, author: a.author, spawnDuty: ctx.spawnDuty, spawn: ctx.spawn, env: ctx.env, lock: ctx.lock,
      });
    },
  },
  {
    name: 'dot.messages',
    mcp: 'dot_messages',
    description: 'List a dot home conversation.',
    inputSchema: schema({
      id: dotId,
      after: num('Return messages after this ID.', { minimum: 1 }),
      limit,
    }, ['id']),
    validate(a) {
      if (a.after !== undefined) validateDutyMessageAfter(a.after);
    },
    http: {
      method: 'GET',
      path: '/api/dots/:id/messages',
      pathParams: ['id'],
    },
    cli: {
      words: 'dot messages',
      positionals: ['id'],
      format: formatMessages,
    },
    handler(ctx, a) {
      const dot = needDot(ctx.store, a.id);
      return ctx.store.listDutyMessages(dot.home_duty_id, a.limit ?? 50, validateDutyMessageAfter(a.after));
    },
  },
];
