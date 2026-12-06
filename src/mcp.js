/** Newline-delimited JSON-RPC MCP server. stdout is reserved for protocol messages. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { parseModelArg } from './candidates.js';
import {
  dotView, DUTY_STATUSES, dutyView, resolveDot, sayToDuty, validateDot, validateDotPersona, validateDotUpdate,
  validateDuty, validateDutyMessageAfter, validateDutyPersona, validateDutyUpdate, validateWakeReason,
  validateDutyRunsOptions,
} from './duties.js';
import { loadConfig, TIER_SIZES } from './config.js';
import { isDueDate } from './due.js';
import { eventView, sayToRun } from './events.js';
import { isValidScope } from './memory.js';
import { listConfiguredPersonas, loadConfiguredPersona, PERSONA_MODES } from './personas.js';
import { MAX_ANSWER_BYTES, readCapped, taskFromPrompt } from './server.js';
import { isLockHeld } from './lock.js';
import { nextRunAt } from './launchd.js';
import { openStore, TASK_PRIORITIES, TASK_STATUSES } from './store.js';
import { makeTracker } from './trackers/index.js';
import { BIN_PATH } from './units.js';
import { filterDoneSince, parseDoneSince } from './task-time.js';
import { runWatch, validateWatch } from './watches.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const prop = (type, description, extra = {}) => ({ type, description, ...extra });
const str = (description, extra) => prop('string', description, extra);
const nullableStr = (description, extra) => prop(['string', 'null'], description, extra);
const num = (description, extra) => prop('integer', description, extra);
const bool = (description) => prop('boolean', description);
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const id = num('Positive run or memory note ID.', { minimum: 1 });
const limit = num('Maximum results, from 1 to 500.', { minimum: 1, maximum: 500 });
const text = str('Nonempty text.');
const taskId = str('Task ID.');
const scope = str('Memory scope: global, persona:<name>, project:<id>, routine:<name>, duty:<id>, or dot:<id>.');
const status = str('Task status.', { enum: TASK_STATUSES });
const priority = str('Task priority.', { enum: TASK_PRIORITIES });
const due = str('Due date as YYYY-MM-DD.');
const taskFields = { title: text, notes: str('Task notes.'), status, priority, assignee: str('Assignee.'), due: str('Due date as YYYY-MM-DD, or none to clear it.') };
const TOOLS = [
  ['agent_start', 'Start a detached persona run and return its reserved run ID.', schema({
    persona: str('Persona name.'), task: text, size: str('Model tier.', { enum: TIER_SIZES }),
    mode: str('Agent mode.', { enum: PERSONA_MODES }), model: str('Forced tool:model[@effort].'),
    dir: str('Working directory relative to the workspace root.'), allow_paid: bool('Allow paid candidates.'),
    dry_run: bool('Record a dry run without launching an agent runner.'),
  }, ['persona', 'task'])],
  ['run_show', 'Show a run and its capped answer.', schema({ run_id: id }, ['run_id'])],
  ['runs_list', 'List recent runs.', schema({ kind: str('Run kind.', { enum: ['agent', 'routine'] }), name: str('Persona or routine name.'), status: str('Run status.', { enum: ['running', 'ok', 'issues', 'error', 'skipped'] }), limit })],
  ['events', 'List agent and launcher messages.', schema({ run_id: id, since: num('Return events after this event ID.', { minimum: 0 }), limit })],
  ['say', 'Reply to a running agent or routine; remember the answer by default.', schema({ run_id: id, message: text, remember: bool('Remember this answer in the run scope.') }, ['run_id', 'message'])],
  ['projects_list', 'List tracker projects and their display names.', schema({})],
  ['task_list', 'List tracker tasks.', schema({ project: str('Project ID.'), status: str('Status filter.', { enum: [...TASK_STATUSES, 'all'] }), assignee: str('Assignee.'), due_before: due, done_since: str('YYYY-MM-DD or ISO datetime; includes open tasks and recently done tasks.') })],
  ['task_show', 'Show a tracker task.', schema({ id: taskId }, ['id'])],
  ['task_add', 'Create a tracker task.', schema({ project: text, title: text, notes: str('Task notes.'), priority, assignee: str('Assignee.'), due }, ['project', 'title'])],
  ['task_update', 'Update tracker task fields.', schema({ id: taskId, ...taskFields }, ['id'])],
  ['task_done', 'Mark a tracker task done.', schema({ id: taskId }, ['id'])],
  ['task_comment', 'Comment on a tracker task.', schema({ id: taskId, text, author: str('Comment author.') }, ['id', 'text'])],
  ['memory_add', 'Add a scoped memory note.', schema({ text, scope, author: str('Note author.') }, ['text'])],
  ['memory_list', 'List memory notes.', schema({ scope, limit })],
  ['memory_search', 'Search memory notes.', schema({ query: text, scope, limit }, ['query'])],
  ['memory_remove', 'Delete a memory note.', schema({ id }, ['id'])],
  ['routines_list', 'List configured routines.', schema({})],
  ['routine_run', 'Start a detached routine run.', schema({ name: str('Routine name.'), dry_run: bool('Run without tracker writes.') }, ['name'])],
  ['dot_add', 'Create a personal assistant dot and its home conversation.', schema({
    name: text, persona: text, size: str('Tier.', { enum: TIER_SIZES }),
    mode: str('Mode.', { enum: PERSONA_MODES }), brief_at: str('Daily brief local time as HH:MM.'),
    rules: str('Dot rules text.'),
  }, ['name'])],
  ['dot_list', 'List dots.', schema({})],
  ['dot_show', 'Show a dot activity view with responsibilities and recent messages.', schema({ id: str('Dot ID or name.') }, ['id'])],
  ['dot_pause', 'Pause a dot and its automatic work.', schema({ id: str('Dot ID or name.') }, ['id'])],
  ['dot_resume', 'Resume a dot and its automatic work.', schema({ id: str('Dot ID or name.') }, ['id'])],
  ['dot_update', 'Update dot fields; pass null to clear persona, size, brief_at, or rules.', schema({
    id: str('Dot ID or name.'), name: text,
    persona: nullableStr('Persona name, or null to clear.'),
    size: nullableStr('Tier, or null to inherit.', { enum: [...TIER_SIZES, null] }),
    mode: str('Mode.', { enum: PERSONA_MODES }),
    brief_at: nullableStr('Daily brief local time as HH:MM, or null to clear.'),
    rules: nullableStr('Dot rules text, or null to clear.'),
  }, ['id'])],
  ['dot_remove', 'Remove a dot (refuses while it owns active responsibilities unless with_duties is true).', schema({
    id: str('Dot ID or name.'), with_duties: bool('Also remove all responsibilities owned by this dot.'),
  }, ['id'])],
  ['dot_say', 'Send a message to a dot and trigger an immediate turn.', schema({ id: str('Dot ID or name.'), text, author: str('Message author, at most 80 characters.') }, ['id', 'text'])],
  ['dot_messages', 'List a dot home conversation.', schema({ id: str('Dot ID or name.'), after: num('Return messages after this ID.', { minimum: 1 }), limit }, ['id'])],
  ['watch_add', 'Add a read-only shell signal for a dot.', schema({ dot: str('Dot ID or name.'), name: text, command: text, every_minutes: num('Minutes between checks, 5 to 1440.', { minimum: 5, maximum: 1440 }) }, ['dot', 'name', 'command'])],
  ['watch_list', 'List watches.', schema({ dot: str('Dot ID or name.') })],
  ['watch_show', 'Show a watch.', schema({ id: str('Watch ID.') }, ['id'])],
  ['watch_update', 'Change a watch.', schema({ id: str('Watch ID.'), name: text, command: text, every_minutes: num('Minutes, 5 to 1440.', { minimum: 5, maximum: 1440 }), status: str('Watch status.', { enum: ['active', 'paused'] }) }, ['id'])],
  ['watch_pause', 'Pause a watch.', schema({ id: str('Watch ID.') }, ['id'])],
  ['watch_resume', 'Resume a watch.', schema({ id: str('Watch ID.') }, ['id'])],
  ['watch_remove', 'Remove a watch.', schema({ id: str('Watch ID.') }, ['id'])],
  ['watch_run', 'Run a watch now without waking its dot.', schema({ id: str('Watch ID.') }, ['id'])],
  ['duty_add', 'Create an ongoing duty.', schema({ goal: text, title: text, persona: text, size: str('Tier.', { enum: TIER_SIZES }), mode: str('Mode.', { enum: PERSONA_MODES }), project: text, assignee: text, dot: str('Dot ID or name.'),
    deep_size: str('Tier for deep rounds; omit to never escalate.', { enum: TIER_SIZES }),
    deep_allow_paid: bool('Let deep rounds use paid candidates (default false).'),
    deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100 (default 4).', { minimum: 0, maximum: 100 }) }, ['goal'])],
  ['duty_update', 'Update ongoing duty fields; pass null to clear persona, size, project, assignee, or dot.', schema({
    id: taskId, title: text, goal: text,
    persona: nullableStr('Persona name, or null to clear.'),
    size: nullableStr('Tier, or null to inherit.', { enum: [...TIER_SIZES, null] }),
    mode: str('Mode.', { enum: PERSONA_MODES }),
    project: nullableStr('Project ID, or null to clear.'),
    assignee: nullableStr('Assignee, or null to clear.'),
    dot: nullableStr('Dot ID or name, or null to clear.'),
    deep_size: nullableStr('Tier for deep rounds, or null to never escalate.', { enum: [...TIER_SIZES, null] }),
    deep_allow_paid: bool('Let deep rounds use paid candidates.'),
    deep_max_per_hour: num('Deep rounds allowed per hour, 0 to 100.', { minimum: 0, maximum: 100 }),
  }, ['id'])],
  ['duty_list', 'List duties.', schema({ status: str('Duty status.', { enum: [...DUTY_STATUSES, 'all'] }), dot: str('Filter by dot ID or name.') })],
  ['duty_runs', 'List duty rounds, oldest first; changed_since includes newly started or finished rounds.', schema({
    after: num('Return rounds after this ID.', { minimum: 0 }), dot: str('Filter by dot ID or name.'), limit,
    changed_since: str('ISO datetime with timezone; include rounds started or finished since then.'),
  })],
  ['duty_show', 'Show a duty and recent runs.', schema({ id: taskId }, ['id'])],
  ['duty_messages', 'List a duty conversation.', schema({ id: taskId, after: num('Return messages after this ID.', { minimum: 1 }), limit }, ['id'])],
  ['duty_say', 'Send a message to a duty.', schema({ id: taskId, text, author: str('Message author, at most 80 characters.') }, ['id', 'text'])],
  ['duty_pause', 'Pause a duty.', schema({ id: taskId }, ['id'])],
  ['duty_resume', 'Resume a duty now.', schema({ id: taskId }, ['id'])],
  ['duty_wake', 'Wake an active duty now, optionally leaving a reason for its next round.', schema({ id: taskId, reason: str('Why it is being woken.') }, ['id'])],
  ['duty_remove', 'Remove a duty.', schema({ id: taskId }, ['id'])],
  ['duty_run', 'Start a detached duty run.', schema({ id: taskId, dry_run: bool('Show candidate and prompt only.') }, ['id'])],
  ['personas_list', 'List usable personas.', schema({})],
].map(([name, description, inputSchema]) => ({ name, description, inputSchema }));
const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const positive = (v) => Number.isSafeInteger(v) && v > 0;

class ParamsError extends Error {}
function validateInput(input, inputSchema, toolName) {
  if (!object(input)) throw new ParamsError('arguments must be an object');
  for (const key of Object.keys(input)) {
    if (!(key in inputSchema.properties)) throw new ParamsError(`unknown argument: ${key}`);
    const rule = inputSchema.properties[key];
    const value = input[key];
    const types = Array.isArray(rule.type) ? rule.type : [rule.type];
    const okType = types.some((t) => (t === 'null' ? value === null : t === 'integer' ? Number.isSafeInteger(value) : typeof value === t));
    if (!okType) throw new ParamsError(`${key} must be ${types.join(' or ')}`);
    if (rule.enum && !rule.enum.includes(value)) throw new ParamsError(`${key} must be one of ${rule.enum.join(', ')}`);
    if (rule.minimum !== undefined && value < rule.minimum || rule.maximum !== undefined && value > rule.maximum) throw new ParamsError(`${key} is out of range`);
  }
  for (const key of inputSchema.required) if (!(key in input)) throw new ParamsError(`missing argument: ${key}`);
  for (const key of ['persona', 'task', 'message', 'project', 'title', 'id', 'text', 'query', 'name', 'dir', 'goal', 'dot']) {
    if (key in input && typeof input[key] === 'string' && !input[key].trim()) throw new ParamsError(`${key} must not be empty`);
  }
  if ((toolName === 'duty_add' || toolName === 'duty_update') && typeof input.assignee === 'string' && !input.assignee.trim()) {
    throw new ParamsError('assignee must not be empty');
  }
  if (input.message?.length > 10_000) throw new ParamsError('message is longer than 10000 characters');
  if (input.scope !== undefined && !isValidScope(input.scope)) throw new ParamsError('invalid memory scope');
  if (input.due !== undefined && (input.due === 'none' ? toolName !== 'task_update' : !isDueDate(input.due))) throw new ParamsError('due must be YYYY-MM-DD');
  if (input.due_before !== undefined && !isDueDate(input.due_before)) throw new ParamsError('due_before must be YYYY-MM-DD');
  if (input.model !== undefined) {
    try { parseModelArg(input.model); } catch (err) { throw new ParamsError(err.message); }
  }
  if ((toolName === 'task_update' || toolName === 'duty_update' || toolName === 'dot_update') && Object.keys(input).length === 1) throw new ParamsError(`${toolName} needs at least one field`);
  return input;
}

function stamp(file) {
  try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; }
  catch { return null; }
}
function cappedAnswer(run, config) {
  if (!run.log_dir) return { answer: null, answer_truncated: false, answer_path: null };
  try {
    const dir = fs.realpathSync(run.log_dir);
    const logs = fs.realpathSync(config.logsDir);
    if (!dir.startsWith(`${logs}${path.sep}`)) return { answer: null, answer_truncated: false, answer_path: null };
    const value = readCapped(path.join(dir, 'answer.md'), MAX_ANSWER_BYTES);
    return { answer: value?.text ?? null, answer_truncated: value?.truncated ?? false,
      answer_path: value ? path.join(dir, 'answer.md') : null };
  } catch { return { answer: null, answer_truncated: false, answer_path: null }; }
}
function viewRun(run) { return { ...run, repo: run.work_dir ? path.basename(run.work_dir) : null }; }
function eventViews(db, rows) {
  return rows.map((row) => eventView(db, row));
}
function detached(spawn, args, config, env, onFailure = () => {}) {
  const child = spawn(process.execPath, [BIN_PATH, '--config', config.path, ...args], {
    cwd: config.root, stdio: 'ignore', detached: true, env,
  });
  child.on?.('error', onFailure);
  child.on?.('close', (code) => { if (code !== 0) onFailure(new Error(`detached process exited with code ${code}`)); });
  child.unref?.();
  if (!positive(child.pid)) throw new Error('detached process has no PID');
  return child.pid;
}
function toolResult(value) {
  const result = Array.isArray(value) ? { items: value } : value;
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
}
function toolError(error) {
  return { isError: true, content: [{ type: 'text', text: error.message }], structuredContent: { error: error.message } };
}

/** Serve until stdin ends. All collaborators are injectable for stream and process tests. */
export async function startMcpServer(config, {
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env,
  spawn = nodeSpawn, store = undefined, tracker = undefined,
} = {}) {
  const db = store ?? openStore(config.root);
  let current = config;
  let configStamp = stamp(config.path);
  let activeTracker = tracker ?? null;
  const refresh = () => {
    const nextStamp = stamp(config.path);
    if (nextStamp === configStamp) return;
    configStamp = nextStamp;
    try {
      const next = loadConfig(config.path);
      if (next.root !== current.root) throw new Error(`root changed from ${current.root} to ${next.root}; restart crewboss mcp to use it`);
      current = next;
      if (!tracker) activeTracker = null;
    } catch (err) { stderr.write(`crewboss mcp: keeping the previous configuration: ${err.message}\n`); }
  };
  const taskTracker = () => {
    activeTracker ??= makeTracker(current.tracker, current.root, { store: db });
    for (const method of ['listTasks', 'getTask', 'updateTask', 'commentTask']) {
      if (typeof activeTracker[method] !== 'function') throw new Error(`the ${current.tracker.type} tracker does not support task commands`);
    }
    return activeTracker;
  };
  const listProjects = async () => {
    const active = taskTracker();
    return typeof active.listProjects === 'function' ? active.listProjects() : [];
  };
  const call = async (name, a) => {
    const t = taskTracker;
    switch (name) {
      case 'agent_start': {
        const persona = loadConfiguredPersona(current, a.persona, { runMode: a.mode ?? null });
        const workDir = path.resolve(current.root, a.dir ?? persona.dir);
        if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) throw new Error(`working directory not found: ${workDir}`);
        const runMode = a.mode ?? persona.mode;
        const runId = db.startRun({ kind: 'agent', name: persona.name, dryRun: a.dry_run ?? false, workDir,
          preflightRequired: runMode === 'write' && persona.preflight.length > 0, reserved: true });
        const args = ['agent', a.persona, a.task, '--run-id', String(runId)];
        for (const [key, flag] of [['size', '--size'], ['mode', '--mode'], ['model', '--model'], ['dir', '--dir']]) if (a[key] !== undefined) args.push(flag, a[key]);
        if (a.allow_paid) args.push('--allow-paid');
        if (a.dry_run) args.push('--dry-run');
        try {
          const pid = detached(spawn, args, current, env, (err) => {
            try {
              const run = db.getRun(runId);
              if (run?.status === 'running' && run.pid === null) db.finishRun(runId, { status: 'error', exitCode: 1, summary: err.message });
            } catch { /* The MCP stream may have closed after the child exited. */ }
          });
          return { run_id: runId, persona: persona.name, pid, status: 'running' };
        } catch (err) {
          db.finishRun(runId, { status: 'error', exitCode: 1, summary: err.message });
          throw err;
        }
      }
      case 'run_show': {
        const run = db.getRun(a.run_id);
        if (!run) throw new Error(`run not found: ${a.run_id}`);
        let task = '';
        if (run.kind === 'agent' && run.log_dir) {
          const prompt = readCapped(path.join(run.log_dir, 'prompt.txt'), MAX_ANSWER_BYTES);
          if (prompt) task = taskFromPrompt(prompt.text);
        }
        return { ...viewRun(run), task, ...cappedAnswer(run, current) };
      }
      case 'runs_list': return db.listRuns({ kind: a.kind ?? null, name: a.name ?? null, limit: 500 }).filter((r) => !a.status || r.status === a.status).slice(0, a.limit ?? 50).map(viewRun);
      case 'events': return eventViews(db, db.listEvents({ runId: a.run_id ?? null, since: a.since ?? 0, limit: a.limit ?? 100 }));
      case 'say': {
        const run = db.getRun(a.run_id);
        if (!run) throw new Error(`run not found: ${a.run_id}`);
        if (run.status !== 'running') throw new Error(`run ${run.id} already finished (${run.status}); nobody will read it`);
        let warning = null;
        const result = sayToRun(db, run, a.message.trim(), {
          remember: a.remember !== false && current.rememberAnswers,
          memoryMaxBytes: current.memoryMaxBytes,
          warn: (message) => { warning = message; stderr.write(`Warning: ${message}\n`); },
        });
        return { ...eventViews(db, [result])[0], ...(warning ? { warning } : {}) };
      }
      case 'task_list': {
        if (a.done_since) parseDoneSince(a.done_since);
        let rows = await t().listTasks({ project: a.project ?? null, status: a.done_since && a.status === undefined ? 'all' : a.status ?? null,
          assignee: a.assignee ?? null, doneSince: a.done_since ?? null });
        if (a.done_since) rows = filterDoneSince(rows, a.done_since);
        if (a.due_before) rows = rows.filter((row) => row.due && row.due <= a.due_before);
        return rows;
      }
      case 'projects_list': return listProjects();
      case 'task_show': {
        const row = await t().getTask(a.id);
        if (!row) throw new Error(`task not found: ${a.id}`);
        return row;
      }
      case 'task_add': return { id: await t().createTask(a.project.trim(), a.title.trim(), a.notes ?? '', a.priority ?? 'medium', a.assignee ?? '', a.due) };
      case 'task_update': return t().updateTask(a.id, Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'id').map(([k, v]) => [k, k === 'due' && v === 'none' ? null : v])));
      case 'task_done': return t().updateTask(a.id, { status: 'done' });
      case 'task_comment': return t().commentTask(a.id, a.author ?? env.USER ?? '', a.text);
      case 'memory_add': return db.addMemory({ scope: a.scope ?? 'global', text: a.text, author: a.author ?? env.USER ?? '' });
      case 'memory_list': return db.listMemory({ scopes: a.scope ? [a.scope] : null, limit: a.limit ?? 50 });
      case 'memory_search': return db.searchMemory(a.query, { scopes: a.scope ? [a.scope] : null, limit: a.limit ?? 20 });
      case 'memory_remove':
        if (!db.removeMemory(a.id)) throw new Error(`memory note not found: ${a.id}`);
        return { id: a.id, removed: true };
      case 'routines_list': {
        let projects = [];
        try { projects = await listProjects(); } catch { /* Routines remain available without project names. */ }
        const projectNames = new Map(projects.map((project) => [String(project.id), String(project.name)]));
        return current.routines.map((r) => {
        let nextRun = null;
        if (r.enabled) {
          try { nextRun = nextRunAt(r.schedule, new Date())?.toISOString() ?? null; } catch { /* Some schedules cannot be expressed on this platform. */ }
        }
        return { name: r.name, mod: r.mod ?? null, enabled: r.enabled, schedule: r.schedule, mode: r.mode, dot: r.dot ?? null, project: r.project,
          project_name: projectNames.get(String(r.project)) ?? String(r.project),
          choice: 'size' in r ? `size ${r.size}` : `${r.tool}:${r.model}`,
          running: isLockHeld(path.join(current.logsDir, 'routines', `${r.name}.lock`)),
          last: db.listRuns({ kind: 'routine', name: r.name, limit: 1 })[0] ?? null, next_run: nextRun };
        });
      }
      case 'routine_run': {
        if (!current.routines.some((r) => r.name === a.name)) throw new Error(`unknown routine: ${a.name}`);
        if (isLockHeld(path.join(current.logsDir, 'routines', `${a.name}.lock`))) throw new Error(`routine ${a.name} is already running`);
        const pid = detached(spawn, ['routines', 'run', a.name, ...(a.dry_run ? ['--dry-run'] : [])], current, env);
        return { started: true, routine: a.name, pid };
      }
      case 'dot_add': {
        const dot = validateDot(a);
        validateDotPersona(current, dot);
        return db.createDot(dot);
      }
      case 'dot_list': return db.listDots();
      case 'dot_show': {
        const dot = dotView(db, a.id);
        if (!dot) throw new Error(`dot not found: ${a.id}`);
        return dot;
      }
      case 'dot_pause':
      case 'dot_resume': {
        const dot = resolveDot(db, a.id);
        return db.setDotPaused(dot.id, name === 'dot_pause');
      }
      case 'dot_update': {
        const existing = resolveDot(db, a.id);
        const { id: _id, ...rawChanges } = a;
        const changes = validateDotUpdate(rawChanges);
        if (changes.persona !== undefined || changes.mode !== undefined) {
          validateDotPersona(current, { ...existing, ...changes });
        }
        return db.updateDot(existing.id, changes);
      }
      case 'dot_remove': {
        const removed = db.removeDot(a.id, { withDuties: a.with_duties === true });
        if (!removed) throw new Error(`dot not found: ${a.id}`);
        return { id: removed.id, name: removed.name, removed: true };
      }
      case 'dot_say': {
        const dot = resolveDot(db, a.id);
        return sayToDuty(current, db, dot.home_duty_id, a.text, { author: a.author, spawn, env });
      }
      case 'dot_messages': {
        const dot = resolveDot(db, a.id);
        return db.listDutyMessages(dot.home_duty_id, a.limit ?? 50, validateDutyMessageAfter(a.after));
      }
      case 'watch_add': return db.createWatch({ dot_id: resolveDot(db, a.dot).id, ...validateWatch(a) });
      case 'watch_list': return db.listWatches({ dotId: a.dot ? resolveDot(db, a.dot).id : null });
      case 'watch_show': {
        const watch = db.getWatch(a.id);
        if (!watch) throw new Error(`watch not found: ${a.id}`);
        return watch;
      }
      case 'watch_update': {
        const { id, ...changes } = a;
        if (!db.getWatch(id)) throw new Error(`watch not found: ${id}`);
        return db.updateWatch(id, validateWatch(changes, { partial: true }));
      }
      case 'watch_pause':
      case 'watch_resume': {
        if (!db.getWatch(a.id)) throw new Error(`watch not found: ${a.id}`);
        return db.updateWatch(a.id, { status: name === 'watch_pause' ? 'paused' : 'active' });
      }
      case 'watch_remove':
        if (!db.removeWatch(a.id)) throw new Error(`watch not found: ${a.id}`);
        return { id: a.id, removed: true };
      case 'watch_run': {
        const watch = db.getWatch(a.id);
        if (!watch) throw new Error(`watch not found: ${a.id}`);
        const result = await runWatch(current, db, watch, { wake: false, stderr, env });
        if (result.error) throw new Error(result.error);
        return result;
      }
      case 'duty_add': {
        const duty = validateDuty(a);
        validateDutyPersona(current, duty);
        const dot_id = duty.dot !== undefined ? resolveDot(db, duty.dot).id : null;
        return db.createDuty({ ...duty, dot_id });
      }
      case 'duty_update': {
        const existing = db.getDuty(a.id);
        if (!existing) throw new Error(`duty not found: ${a.id}`);
        const { id: _id, ...rawChanges } = a;
        const changes = validateDutyUpdate(rawChanges);
        if (changes.dot !== undefined) {
          changes.dot_id = changes.dot === null ? null : resolveDot(db, changes.dot).id;
          delete changes.dot;
        }
        if (changes.persona !== undefined || changes.mode !== undefined) {
          validateDutyPersona(current, { ...existing, ...changes });
        }
        return db.updateDuty(a.id, changes);
      }
      case 'duty_list': {
        const dotId = a.dot !== undefined ? resolveDot(db, a.dot).id : null;
        return db.listDuties({ status: a.status ?? 'all', dotId });
      }
      case 'duty_runs': {
        const dotId = a.dot !== undefined ? resolveDot(db, a.dot).id : null;
        return db.listDutyRunsFeed({ ...validateDutyRunsOptions({ after: a.after ?? null, limit: a.limit ?? null,
          changedSince: a.changed_since ?? null }), dotId });
      }
      case 'duty_show': {
        const duty = dutyView(db, a.id);
        if (!duty) throw new Error(`duty not found: ${a.id}`);
        return duty;
      }
      case 'duty_messages':
        if (!db.getDuty(a.id)) throw new Error(`duty not found: ${a.id}`);
        return db.listDutyMessages(a.id, a.limit ?? 50, validateDutyMessageAfter(a.after));
      case 'duty_say':
        return sayToDuty(current, db, a.id, a.text, { author: a.author, spawn, env });
      case 'duty_pause':
      case 'duty_resume': {
        if (!db.getDuty(a.id)) throw new Error(`duty not found: ${a.id}`);
        return db.setDutyStatus(a.id, name === 'duty_pause' ? 'paused' : 'active');
      }
      case 'duty_wake': {
        if (!db.getDuty(a.id)) throw new Error(`duty not found: ${a.id}`);
        return db.wakeDuty(a.id, validateWakeReason(a.reason));
      }
      case 'duty_remove':
        if (!db.removeDuty(a.id)) throw new Error(`duty not found: ${a.id}`);
        return { id: a.id, removed: true };
      case 'duty_run': {
        if (!db.getDuty(a.id)) throw new Error(`duty not found: ${a.id}`);
        if (isLockHeld(path.join(current.logsDir, 'duties', `${a.id}.lock`))) throw new Error(`duty ${a.id} is already running`);
        const pid = detached(spawn, ['duty', 'run', a.id, ...(a.dry_run ? ['--dry-run'] : [])], current, env);
        return { started: true, duty: a.id, pid };
      }
      case 'personas_list': return listConfiguredPersonas(current).map((p) => ({
        name: p.name, mod: p.mod, size: p.size, mode: p.mode, dir: p.dir, description: p.body.split(/\r?\n/)[0],
      }));
      default: throw new ParamsError(`unknown tool: ${name}`);
    }
  };
  const send = (message) => stdout.write(`${JSON.stringify(message)}\n`);
  const error = (idValue, code, message) => send({ jsonrpc: '2.0', id: idValue, error: { code, message } });
  try {
    for await (const line of readline.createInterface({ input: stdin, crlfDelay: Infinity })) {
      let request;
      try { request = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); continue; }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || ('id' in request && !(typeof request.id === 'string' || typeof request.id === 'number'))) {
        error(object(request) && 'id' in request ? request.id : null, -32600, 'Invalid Request');
        continue;
      }
      const hasId = 'id' in request;
      if (!hasId) continue;
      try {
        let result;
        if (request.method === 'initialize') {
          if (!object(request.params) || typeof request.params.protocolVersion !== 'string') throw new ParamsError('initialize needs protocolVersion');
          result = { protocolVersion: PROTOCOLS.includes(request.params.protocolVersion) ? request.params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'crewboss', version: VERSION }, instructions: 'Crewboss runs coding agents, routines, tasks, and memory. Agent runs are asynchronous: start one, then poll events and run_show.' };
        } else if (request.method === 'ping') result = {};
        else if (request.method === 'tools/list') result = { tools: TOOLS };
        else if (request.method === 'tools/call') {
          if (!object(request.params) || typeof request.params.name !== 'string') throw new ParamsError('tools/call needs a tool name');
          const tool = TOOL_BY_NAME.get(request.params.name);
          if (!tool) throw new ParamsError(`unknown tool: ${request.params.name}`);
          const args = validateInput(request.params.arguments === undefined ? {} : request.params.arguments, tool.inputSchema, tool.name);
          refresh();
          try { result = toolResult(await call(tool.name, args)); }
          catch (err) { result = toolError(err); }
        } else { error(request.id, -32601, 'Method not found'); continue; }
        send({ jsonrpc: '2.0', id: request.id, result });
      } catch (err) {
        if (err instanceof ParamsError) error(request.id, -32602, err.message);
        else { stderr.write(`crewboss mcp: ${err.stack ?? err.message}\n`); error(request.id, -32603, 'Internal error'); }
      }
    }
  } finally { if (!store) db.close(); }
}
