/** Command-line entry point for the `crewboss` binary. */
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAgent } from './agent.js';
import {
  DUTY_STATUSES, DUTY_UPDATE_FIELDS, dutyView, runDuty, tick, validateDuty, validateDutyMessage, validateDutyPersona,
  validateDutyUpdate,
} from './duties.js';
import { findConfig, loadConfig, TIER_SIZES } from './config.js';
import { UnsupportedError } from './errors.js';
import { EVENTS_ACTIONS, resolveRunId, runEventsCommand } from './events.js';
import { isValidScope, MEMORY_ACTIONS, runMemoryCommand } from './memory.js';
import { PERSONA_MODES } from './personas.js';
import { LOG_NAME, logPresenceError, PRESENCE_ACTIONS, runPresenceCommand } from './presence.js';
import { listRoutines, runRoutine } from './routines.js';
import { resolveNotify } from './session.js';
import {
  DEFAULT_HOST, DEFAULT_PORT, exposureWarning, isLoopback, isWildcard, noTokenWarning, parsePublicUrl, startServer,
} from './server.js';
import {
  LIST_STATUSES, runTaskCommand, TASK_ACTIONS, TASK_PRIORITIES, TASK_STATUSES,
} from './tasks.js';
import { isDueDate } from './due.js';
import { parseDoneSince } from './task-time.js';
import { initWorkspace } from './init.js';
import { startMcpServer } from './mcp.js';
import { manageSchedules } from './schedule.js';
import { runModCommand } from './mods.js';
import { NOTIFY_KINDS, openStore } from './store.js';

export const USAGE = `usage: crewboss [--config PATH] <command> ...

commands:
  init [--dir DIR] [--force] [--json]
  agent <persona> "<task>" [--size small|medium|large] [--mode read|write]
        [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
        [--notify SESSION] [--run-id ID] (reserved MCP run)
        (--notify defaults to $CREWBOSS_NOTIFY, else uds:$CLAUDE_CODE_MESSAGING_SOCKET, unless run inside an agent)
  notify [--kind blocked|question|note] [--run ID] [--json] "<message>"      (for agents: tell whoever launched you)
  inbox [--run ID] [--json]                                                  (for agents: read their messages)
  events [--follow] [--since ID] [--run ID] [--session ADDR | --all-sessions] [--all] [--limit N] [--json]
                                                                              (for the launcher: watch the agents of this session)
  say <run id> "<message>" [--no-remember] [--json]                          (for the launcher: answer an agent)
  presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]        (for main session hooks)
  routines list
  routines run <name> [--dry-run]
  routines install | uninstall
  duty add "<goal>" [--title T] [--persona P] [--size small|medium|large] [--mode read|write] [--project P] [--assignee A] [--json]
  duty update <id> [--title T] [--goal G] [--persona P|--no-persona] [--size S|--no-size] [--mode read|write] [--project P|--no-project] [--assignee A|--no-assignee] [--json]
  duty list [--status active|paused|done|all] [--json]
  duty show|pause|resume|rm <id> [--json]
  duty run <id> [--dry-run] [--json]
  duty say <id> "<text>" [--json] | duty say --ref <ref> "<text>" [--json]
  duty messages <id> [--limit N] [--json]
  tick
  mod add <source> [--ref REF] [--yes] [--json]
  mod search [query] [--json] [--limit N]
  mod list [--json]
  mod update <name> [--ref REF] [--yes] [--json]
  mod remove <name> [--yes]
  mod install [--json]
  task list [--project P] [--status open|in_progress|done|all] [--assignee A] [--due-before YYYY-MM-DD] [--done-since DATE] [--json]
  task projects [--json]
  task tidy [--stale-days N] [--dry-run] [--json]
  task show <id> [--json]
  task add <project> "<title>" [--notes N] [--priority high|medium|low] [--assignee A] [--due YYYY-MM-DD] [--json]
  task update <id> [--title T] [--notes N] [--status S] [--priority P] [--assignee A] [--due YYYY-MM-DD|none] [--json]
  task done <id> [--json]
  task comment <id> "<text>" [--author A] [--json]
  memory add "<text>" [--scope S] [--author A] [--json]
  memory list [--scope S] [--limit N] [--json]
  memory search "<query>" [--scope S] [--limit N] [--json]
  memory rm <id> [--json]
  serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR] [--no-token]
  mcp                                                                   (stdio MCP server)
        (--public-url is required with --host 0.0.0.0 or ::)

Memory scopes: global (default for add), persona:<name>, project:<id>, routine:<name>, duty:<id>.
presence is silent and always exits 0 (errors go to <logs_dir>/presence.log); the session is --session, else
uds:$CLAUDE_CODE_MESSAGING_SOCKET, else claude-<first 8 characters of session_id> read from the hook JSON on stdin;
the main session label is --label, else <cwd folder>·<short id>; with $CREWBOSS_RUN_ID it does nothing.
notify and inbox use $CREWBOSS_RUN_ID and $CREWBOSS_CONFIG, which crewboss sets for the agents it launches.
The config is read from --config, then $CREWBOSS_CONFIG, then ./crewboss.json.
`;

const AGENT_OPTIONS = {
  size: { type: 'string' },
  mode: { type: 'string' },
  model: { type: 'string' },
  dir: { type: 'string' },
  'allow-paid': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  attachment: { type: 'string' },
  notify: { type: 'string' },
  'run-id': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};
const ROUTINE_ACTIONS = ['list', 'run', 'install', 'uninstall'];
const DUTY_SPECS = {
  add: { positions: ['goal'], options: ['title', 'persona', 'size', 'mode', 'project', 'assignee'] },
  update: {
    positions: ['id'],
    options: ['title', 'goal', 'persona', 'size', 'mode', 'project', 'assignee'],
    flags: ['no-persona', 'no-size', 'no-project', 'no-assignee'],
  },
  list: { positions: [], options: ['status'] },
  show: { positions: ['id'], options: [] }, pause: { positions: ['id'], options: [] },
  resume: { positions: ['id'], options: [] }, rm: { positions: ['id'], options: [] },
  run: { positions: ['id'], options: ['dry-run'] },
  say: { positions: ['id', 'text'], options: ['ref'] },
  messages: { positions: ['id'], options: ['limit'] },
};

function formatDuty(duty) {
  const local = (value) => value ? new Date(value).toLocaleString() : 'never';
  const lines = [
    `${duty.title} (${duty.id})`,
    `Status: ${duty.awaiting_reply ? 'waiting for reply' : duty.status}`,
    `Mode: ${duty.mode}`,
    `Size: ${duty.size ?? 'automatic'}`,
    `Persona: ${duty.persona ?? 'none'}`,
    `Project: ${duty.project ?? 'none'}`,
    `Next check: ${local(duty.next_check_at)}`,
    `Last run: ${local(duty.last_run_at)}`,
    `Goal: ${duty.goal}`,
    'Last runs:',
  ];
  if (!duty.runs.length) lines.push('  none');
  for (const run of duty.runs) {
    lines.push(`  ${local(run.started_at)} [${run.status}] ${run.summary || '(no summary)'}`);
    lines.push(`    Actions: ${run.actions.length ? run.actions.join('; ') : 'none'}`);
  }
  lines.push('Recent messages:');
  if (!duty.messages.length) lines.push('  none');
  for (const message of duty.messages) lines.push(`  ${local(message.at)} ${message.direction} ${message.kind}: ${message.text}`);
  return lines.join('\n');
}

function parseDuty(rest) {
  const [action, ...args] = rest;
  const spec = DUTY_SPECS[action];
  if (!spec) throw new UsageError(`duty needs one of: ${Object.keys(DUTY_SPECS).join(', ')}`);
  const options = { json: { type: 'boolean' } };
  for (const name of spec.options) options[name] = { type: name === 'dry-run' ? 'boolean' : 'string' };
  for (const name of spec.flags ?? []) options[name] = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  const expected = action === 'say' && values.ref ? 1 : spec.positions.length;
  if (positionals.length !== expected) throw new UsageError(`duty ${action} needs ${values.ref ? '<text>' : spec.positions.map((p) => `<${p}>`).join(' ') || 'no arguments'}`);
  const dutyArgs = { ...values };
  (action === 'say' && values.ref ? ['text'] : spec.positions).forEach((key, index) => { dutyArgs[key] = positionals[index]; });
  if (action === 'add') validateDuty(dutyArgs);
  if (action === 'update') {
    const changes = {};
    for (const key of DUTY_UPDATE_FIELDS) {
      const clearFlag = `no-${key}`;
      if (values[clearFlag] && values[key] !== undefined) throw new UsageError(`--${key} and --${clearFlag} cannot be combined`);
      if (values[clearFlag]) changes[key] = null;
      else if (values[key] !== undefined) changes[key] = values[key];
    }
    try { dutyArgs.changes = validateDutyUpdate(changes); }
    catch (err) { throw new UsageError(err.message); }
  }
  if (action === 'list' && dutyArgs.status && ![...DUTY_STATUSES, 'all'].includes(dutyArgs.status)) throw new UsageError('invalid duty status');
  if (action === 'messages' && dutyArgs.limit !== undefined && (!/^[1-9][0-9]*$/.test(dutyArgs.limit) || Number(dutyArgs.limit) > 500)) throw new UsageError('limit must be from 1 to 500');
  if (action === 'say') validateDutyMessage(dutyArgs.text);
  return { action, dutyArgs };
}

class UsageError extends Error {}

function parseGlobal(argv) {
  const args = [...argv];
  let configPath = null;
  while (args.length && args[0].startsWith('-')) {
    const arg = args.shift();
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--config') {
      configPath = args.shift();
      if (!configPath) throw new UsageError('--config needs a path');
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else {
      throw new UsageError(`unknown option '${arg}'`);
    }
  }
  return { configPath, command: args.shift(), rest: args };
}

function parseAgent(rest) {
  const { values, positionals } = parseArgs({ args: rest, options: AGENT_OPTIONS, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (positionals.length !== 2) throw new UsageError('agent needs <persona> and "<task>"');
  if (values.size && !TIER_SIZES.includes(values.size)) {
    throw new UsageError(`--size must be one of ${TIER_SIZES.join(', ')}`);
  }
  if (values.mode && !PERSONA_MODES.includes(values.mode)) {
    throw new UsageError(`--mode must be one of ${PERSONA_MODES.join(', ')}`);
  }
  if (values['run-id'] !== undefined && !/^[1-9][0-9]*$/.test(values['run-id'])) throw new UsageError('--run-id must be a positive integer');
  return { persona: positionals[0], task: positionals[1], values };
}

function parseInit(rest) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: { dir: { type: 'string' }, force: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('init takes no positional arguments');
  if (values.dir !== undefined && !values.dir.trim()) throw new UsageError('--dir must not be empty');
  return { initArgs: { dir: values.dir, force: values.force, json: values.json } };
}

function parseRoutines(rest) {
  const [action, ...args] = rest;
  if (!ROUTINE_ACTIONS.includes(action)) throw new UsageError(`routines needs one of: ${ROUTINE_ACTIONS.join(', ')}`);
  const options = action === 'run'
    ? { 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    : { help: { type: 'boolean', short: 'h' } };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (action === 'run' && positionals.length !== 1) throw new UsageError('routines run needs <name>');
  if (action !== 'run' && positionals.length) throw new UsageError(`routines ${action} takes no arguments`);
  return { action, name: positionals[0], dryRun: values['dry-run'] ?? false };
}

function parseMod(rest) {
  const [action, ...remaining] = rest;
  const positions = { add: ['source'], search: [], list: [], update: ['name'], remove: ['name'], install: [] };
  if (!Object.hasOwn(positions, action)) throw new UsageError('mod needs one of: add, search, list, update, remove, install');
  const options = { help: { type: 'boolean', short: 'h' } };
  if (action === 'add' || action === 'update') options.ref = { type: 'string' };
  if (action === 'search') options.limit = { type: 'string' };
  if (['add', 'update', 'remove'].includes(action)) options.yes = { type: 'boolean' };
  if (action !== 'remove') options.json = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args: remaining, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (action === 'search' ? positionals.length > 1 : positionals.length !== positions[action].length) {
    throw new UsageError(action === 'search' ? 'mod search accepts at most one query' :
      `mod ${action} needs ${positions[action].map((x) => `<${x}>`).join(' ') || 'no arguments'}`);
  }
  if (values.ref !== undefined && !values.ref.trim()) throw new UsageError('--ref must not be empty');
  if (values.limit !== undefined && (!/^[1-9][0-9]*$/.test(values.limit) || Number(values.limit) > 50)) {
    throw new UsageError('--limit must be an integer from 1 to 50');
  }
  const modArgs = { ...values };
  if (action === 'search') { modArgs.query = positionals[0] ?? ''; modArgs.limit = values.limit === undefined ? 20 : Number(values.limit); }
  positions[action].forEach((key, i) => { modArgs[key] = positionals[i]; });
  return { modAction: action, modArgs };
}

const TASK_SPECS = {
  list: { positionals: [], options: ['project', 'status', 'assignee', 'due-before', 'done-since'] },
  projects: { positionals: [], options: [] },
  tidy: { positionals: [], options: ['stale-days', 'dry-run'] },
  show: { positionals: ['id'], options: [] },
  add: { positionals: ['project', 'title'], options: ['notes', 'priority', 'assignee', 'due'] },
  update: { positionals: ['id'], options: ['title', 'notes', 'status', 'priority', 'assignee', 'due'] },
  done: { positionals: ['id'], options: [] },
  comment: { positionals: ['id', 'text'], options: ['author'] },
};

function parseTask(rest) {
  const [action, ...args] = rest;
  const spec = TASK_SPECS[action];
  if (!spec) throw new UsageError(`task needs one of: ${TASK_ACTIONS.join(', ')}`);
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const name of spec.options) options[name] = { type: name === 'dry-run' ? 'boolean' : 'string' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (positionals.length !== spec.positionals.length) {
    throw new UsageError(`task ${action} needs ${spec.positionals.map((p) => `<${p}>`).join(' ') || 'no arguments'}`);
  }
  const taskArgs = { ...values };
  if (taskArgs['done-since'] !== undefined) {
    try { parseDoneSince(taskArgs['done-since']); } catch { throw new UsageError('--done-since must be YYYY-MM-DD or an ISO datetime'); }
    taskArgs.doneSince = taskArgs['done-since'];
    delete taskArgs['done-since'];
  }
  if (action === 'tidy') {
    if (taskArgs['stale-days'] !== undefined && (!/^[1-9][0-9]*$/.test(taskArgs['stale-days']) || Number(taskArgs['stale-days']) > 365)) {
      throw new UsageError('--stale-days must be an integer from 1 to 365');
    }
    taskArgs.staleDays = taskArgs['stale-days'] === undefined ? undefined : Number(taskArgs['stale-days']);
    taskArgs.dryRun = taskArgs['dry-run'] ?? false;
  }
  if (taskArgs['due-before'] !== undefined) {
    taskArgs.dueBefore = taskArgs['due-before'];
    delete taskArgs['due-before'];
    if (!isDueDate(taskArgs.dueBefore)) throw new UsageError('--due-before must be a date in YYYY-MM-DD format');
  }
  if (taskArgs.due !== undefined) {
    if (action === 'update' && taskArgs.due === 'none') taskArgs.due = null;
    else if (!isDueDate(taskArgs.due)) throw new UsageError('--due must be a date in YYYY-MM-DD format (or none for update)');
  }
  spec.positionals.forEach((name, i) => { taskArgs[name] = positionals[i]; });
  const statuses = action === 'list' ? LIST_STATUSES : TASK_STATUSES;
  if (taskArgs.status !== undefined && !statuses.includes(taskArgs.status)) {
    throw new UsageError(`--status must be one of ${statuses.join(', ')}`);
  }
  if (taskArgs.priority !== undefined && !TASK_PRIORITIES.includes(taskArgs.priority)) {
    throw new UsageError(`--priority must be one of ${TASK_PRIORITIES.join(', ')}`);
  }
  for (const name of [...spec.positionals, 'title']) {
    if (taskArgs[name] !== undefined && !taskArgs[name].trim()) throw new UsageError(`${name} must not be empty`);
  }
  if (action === 'update' && !spec.options.some((name) => taskArgs[name] !== undefined)) {
    throw new UsageError('task update needs at least one of --title, --notes, --status, --priority, --assignee, --due');
  }
  return { action, taskArgs };
}

const MEMORY_SPECS = {
  add: { positionals: ['text'], options: ['scope', 'author'] },
  list: { positionals: [], options: ['scope', 'limit'] },
  search: { positionals: ['query'], options: ['scope', 'limit'] },
  rm: { positionals: ['id'], options: [] },
};

function parseMemory(rest) {
  const [action, ...args] = rest;
  const spec = MEMORY_SPECS[action];
  if (!spec) throw new UsageError(`memory needs one of: ${MEMORY_ACTIONS.join(', ')}`);
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const name of spec.options) options[name] = { type: 'string' };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (positionals.length !== spec.positionals.length) {
    throw new UsageError(`memory ${action} needs ${spec.positionals.map((p) => `<${p}>`).join(' ') || 'no arguments'}`);
  }
  const memoryArgs = { ...values };
  spec.positionals.forEach((name, i) => { memoryArgs[name] = positionals[i]; });
  for (const name of spec.positionals) {
    if (!memoryArgs[name].trim()) throw new UsageError(`${name} must not be empty`);
  }
  if (memoryArgs.scope !== undefined && !isValidScope(memoryArgs.scope)) {
    throw new UsageError(`invalid scope '${memoryArgs.scope}'; use global, persona:<name>, project:<id>, routine:<name> or duty:<id>`);
  }
  if (memoryArgs.limit !== undefined && !/^[1-9][0-9]*$/.test(memoryArgs.limit)) {
    throw new UsageError('--limit must be a positive integer');
  }
  if (action === 'rm' && !/^[1-9][0-9]*$/.test(memoryArgs.id)) throw new UsageError('memory rm needs a numeric <id>');
  return { action, memoryArgs };
}

const EVENTS_SPECS = {
  notify: { positionals: ['message'], options: ['kind', 'run'], flags: ['json'] },
  inbox: { positionals: [], options: ['run'], flags: ['json'] },
  events: { positionals: [], options: ['since', 'run', 'limit', 'session'], flags: ['follow', 'all', 'all-sessions', 'json'] },
  say: { positionals: ['run', 'message'], options: [], flags: ['json', 'no-remember'] },
};

/** notify, inbox, events and say: the channel between an agent and whoever launched it. */
function parseEvents(action, rest) {
  const spec = EVENTS_SPECS[action];
  const options = { help: { type: 'boolean', short: 'h' } };
  for (const name of spec.options) options[name] = { type: 'string' };
  for (const name of spec.flags) options[name] = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args: rest, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (positionals.length !== spec.positionals.length) {
    throw new UsageError(`${action} needs ${spec.positionals.map((p) => `<${p}>`).join(' ') || 'no arguments'}`);
  }
  const eventsArgs = { ...values };
  spec.positionals.forEach((name, i) => { eventsArgs[name] = positionals[i]; });
  if (eventsArgs.message !== undefined && !eventsArgs.message.trim()) throw new UsageError('message must not be empty');
  if (eventsArgs.kind !== undefined && !NOTIFY_KINDS.includes(eventsArgs.kind)) {
    throw new UsageError(`--kind must be one of ${NOTIFY_KINDS.join(', ')}`);
  }
  for (const name of ['run', 'since']) {
    const pattern = name === 'since' ? /^[0-9]+$/ : /^[1-9][0-9]*$/;
    if (eventsArgs[name] !== undefined && !pattern.test(eventsArgs[name])) {
      throw new UsageError(`${name === 'run' ? '--run' : '--since'} must be ${name === 'run' ? 'a positive' : 'a non-negative'} integer`);
    }
  }
  if (eventsArgs['all-sessions'] && eventsArgs.session !== undefined) throw new UsageError('--session and --all-sessions cannot be combined');
  if (eventsArgs.session !== undefined && !eventsArgs.session.trim()) throw new UsageError('--session must not be empty');
  if (action === 'say' && !/^[1-9][0-9]*$/.test(eventsArgs.run)) throw new UsageError('say needs a numeric <run id>');
  if (eventsArgs.limit !== undefined && !/^[1-9][0-9]*$/.test(eventsArgs.limit)) throw new UsageError('--limit must be a positive integer');
  return { eventsAction: action, eventsArgs };
}

/** presence: lenient, because a hook must never fail; anything odd is reported as `invalid` and logged. */
function parsePresence(rest) {
  try {
    const { values, positionals } = parseArgs({
      args: rest, options: { session: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true, strict: true,
    });
    if (values.help) return { help: true };
    const [action, ...extra] = positionals;
    if (!PRESENCE_ACTIONS.includes(action) || extra.length) throw new Error(`presence needs one of: ${PRESENCE_ACTIONS.join(', ')}`);
    return { presenceArgs: { action, session: values.session, label: values.label, cwd: values.cwd } };
  } catch (err) {
    return { presenceInvalid: err.message };
  }
}

function parseServe(rest) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' }, ui: { type: 'string' }, 'no-token': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('serve takes no arguments');
  const port = values.port ?? String(DEFAULT_PORT);
  if (!/^[0-9]+$/.test(port) || Number(port) > 65535) throw new UsageError('--port must be a number between 0 and 65535');
  const host = values.host ?? DEFAULT_HOST;
  if (!host.trim() || /[\s/]/.test(host)) throw new UsageError('--host must be a host name or address');
  const publicUrl = values['public-url'] ?? null;
  if (publicUrl !== null) {
    try {
      parsePublicUrl(publicUrl);
    } catch (err) {
      throw new UsageError(`--public-url: ${err.message}`);
    }
  } else if (isWildcard(host)) {
    throw new UsageError(`--host ${host} listens on every interface; add --public-url with the address people will open, `
      + `e.g. --public-url http://192.168.1.10:${port}`);
  }
  return { port: Number(port), host, publicUrl, ui: values.ui, noToken: values['no-token'] ?? false };
}

/** Resolve on SIGINT or SIGTERM. */
function untilStopped() {
  return new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

function parseCommand(argv) {
  const global = parseGlobal(argv);
  if (global.help) return global;
  if (!global.command) throw new UsageError('missing command');
  if (global.command === 'init') return { ...global, ...parseInit(global.rest) };
  if (global.command === 'agent') return { ...global, ...parseAgent(global.rest) };
  if (global.command === 'routines') return { ...global, ...parseRoutines(global.rest) };
  if (global.command === 'duty') return { ...global, ...parseDuty(global.rest) };
  if (global.command === 'tick') {
    if (global.rest.length) throw new UsageError('tick takes no arguments');
    return global;
  }
  if (global.command === 'mod') return { ...global, ...parseMod(global.rest) };
  if (global.command === 'task') return { ...global, ...parseTask(global.rest) };
  if (global.command === 'memory') return { ...global, ...parseMemory(global.rest) };
  if (global.command === 'serve') return { ...global, ...parseServe(global.rest) };
  if (global.command === 'mcp') {
    if (global.rest.length) throw new UsageError('mcp takes no arguments');
    return global;
  }
  if (global.command === 'presence') return { ...global, ...parsePresence(global.rest) };
  if (EVENTS_ACTIONS.includes(global.command)) return { ...global, ...parseEvents(global.command, global.rest) };
  throw new UsageError(`unknown command '${global.command}'`);
}

async function runRoutinesCommand(config, parsed, deps) {
  const { stdout } = deps;
  if (parsed.action === 'list') {
    listRoutines(config, { stdout });
    return 0;
  }
  if (parsed.action === 'run') {
    const routine = config.routines.find((r) => r.name === parsed.name);
    if (!routine) throw new UsageError(`unknown routine: ${parsed.name}`);
    return runRoutine(config, routine, {
      dryRun: parsed.dryRun,
      tracker: deps.tracker,
      launch: deps.launch,
      collect: deps.collect,
      which: deps.which,
      stdout,
      stderr: deps.stderr,
    });
  }
  const { scheduler, installed, removed } = manageSchedules(config, {
    uninstall: parsed.action === 'uninstall',
    platform: deps.platform,
    unitDir: deps.unitDir,
    systemctl: deps.systemctl,
    agentsDir: deps.agentsDir,
    launchctl: deps.launchctl,
    uid: deps.uid,
  });
  for (const name of removed) stdout.write(`removed ${config.unitPrefix}${name} (${scheduler})\n`);
  for (const name of installed) stdout.write(`installed ${config.unitPrefix}${name} (${scheduler})\n`);
  return 0;
}

/**
 * Run the CLI and resolve with the process exit code: 0 ok, 1 runtime error, 2 usage error.
 * The extra options inject collaborators for tests (launch, tracker, collect, which, systemctl, unitDir).
 */
export async function main(argv, {
  env = process.env,
  cwd = process.cwd(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  ...deps
} = {}) {
  const usageError = (err) => {
    stderr.write(`crewboss: error: ${err.message}\nRun crewboss --help for usage.\n`);
    return 2;
  };
  let parsed;
  try {
    parsed = parseCommand(argv);
  } catch (err) {
    // A hook never fails, not even with a broken command line.
    if (argv.includes('presence')) {
      logPresenceError(path.join(os.tmpdir(), LOG_NAME), `presence: ${err.message}`);
      return 0;
    }
    return usageError(err);
  }
  if (parsed.command === 'presence' && parsed.presenceInvalid) {
    logPresenceError(path.join(os.tmpdir(), LOG_NAME), `presence: ${parsed.presenceInvalid}`);
    return 0;
  }
  if (parsed.help) {
    stdout.write(USAGE);
    return 0;
  }

  if (parsed.command === 'presence') {
    return runPresenceCommand(parsed.presenceArgs, { configPath: parsed.configPath, env, cwd, stdin, store: deps.store, now: deps.now });
  }

  try {
    if (parsed.command === 'init') {
      return await initWorkspace(parsed.initArgs, { cwd, env, stdout, stderr, ...deps });
    }
    // Before the config: an agent without a run should be told that, not about a missing config.
    if (parsed.command === 'notify' || parsed.command === 'inbox') resolveRunId(parsed.eventsArgs.run, env);
    const config = loadConfig(findConfig({ cliPath: parsed.configPath, env, cwd }),
      parsed.command === 'serve' ? { ui: parsed.ui, uiBase: cwd } : { skipMods: parsed.command === 'mod' });
    if (parsed.command === 'mod') {
      return await runModCommand(config, parsed.modAction, parsed.modArgs,
        { cwd, stdin, stdout, stderr, spawn: deps.spawn, git: deps.git, lock: deps.lock, fetch: deps.fetch, env });
    }
    if (parsed.command === 'mcp') {
      await startMcpServer(config, { stdin, stdout, stderr, env, spawn: deps.spawn, store: deps.store, tracker: deps.tracker });
      return 0;
    }
    if (EVENTS_ACTIONS.includes(parsed.command)) {
      const follow = parsed.command === 'events' && parsed.eventsArgs.follow;
      return await runEventsCommand(config, parsed.command, parsed.eventsArgs, {
        store: deps.store,
        stdout,
        stderr,
        env,
        ...(follow ? { stopped: (deps.untilStopped ?? untilStopped)(), pollMs: deps.pollMs } : {}),
      });
    }
    if (parsed.command === 'routines') {
      return await runRoutinesCommand(config, parsed, { ...deps, stdout, stderr });
    }
    if (parsed.command === 'tick') return await tick(config, { ...deps, stdout, stderr });
    if (parsed.command === 'duty') {
      const db = deps.store ?? openStore(config.root);
      try {
        const { action, dutyArgs: args } = parsed;
        const print = (value) => stdout.write(`${args.json ? JSON.stringify(value, null, 2) : Array.isArray(value) ? value.map((d) => `${d.id} ${d.awaiting_reply ? 'waiting for reply' : d.status} ${d.title}`).join('\n') : action === 'show' ? formatDuty(value) : action === 'rm' ? `${value.id} removed` : `${value.id} ${value.status} ${value.title}`}\n`);
        if (action === 'add') {
          const value = validateDuty(args);
          validateDutyPersona(config, value);
          print(db.createDuty(value, new Date((deps.now ?? Date.now)()).toISOString()));
          return 0;
        }
        if (action === 'list') { print(db.listDuties({ status: args.status ?? 'all' })); return 0; }
        const dutyId = action === 'say' && args.ref ? db.dutyIdForRef(args.ref) : args.id;
        if (action === 'say' && args.ref && !dutyId) throw new Error(`duty message ref not found: ${args.ref}`);
        const duty = db.getDuty(dutyId);
        if (!duty) throw new Error(`duty not found: ${dutyId}`);
        if (action === 'say') {
          const message = db.sayToDuty(duty.id, validateDutyMessage(args.text), new Date((deps.now ?? Date.now)()).toISOString());
          stdout.write(`${args.json ? JSON.stringify(message, null, 2) : `Message #${message.id} sent to duty ${duty.id}`}\n`);
          return 0;
        }
        if (action === 'messages') {
          const messages = db.listDutyMessages(duty.id, Number(args.limit ?? 50));
          stdout.write(`${args.json ? JSON.stringify(messages, null, 2) : messages.map((m) => `#${m.id} ${m.at} ${m.direction} ${m.kind}: ${m.text}`).join('\n')}\n`);
          return 0;
        }
        if (action === 'show') { print(dutyView(db, duty.id)); return 0; }
        if (action === 'update') {
          if (args.changes.persona !== undefined || args.changes.mode !== undefined) {
            validateDutyPersona(config, { ...duty, ...args.changes });
          }
          print(db.updateDuty(duty.id, args.changes, new Date((deps.now ?? Date.now)()).toISOString()));
          return 0;
        }
        if (action === 'pause' || action === 'resume') { print(db.setDutyStatus(duty.id, action === 'pause' ? 'paused' : 'active', new Date((deps.now ?? Date.now)()).toISOString())); return 0; }
        if (action === 'rm') { db.removeDuty(duty.id); print({ id: duty.id, removed: true }); return 0; }
        if (action === 'run') {
          if (args['dry-run']) return await runDuty(config, duty, { ...deps, store: db, dryRun: true, stdout, stderr });
          const code = await runDuty(config, duty, { ...deps, store: db, stdout: args.json ? { write() {} } : stdout, stderr });
          if (args.json) print(dutyView(db, duty.id));
          return code;
        }
      } finally { if (!deps.store) db.close(); }
    }
    if (parsed.command === 'serve') {
      const warning = exposureWarning(parsed.host);
      if (warning) stderr.write(`crewboss: ${warning}\n`);
      const noToken = parsed.noToken || env.CREWBOSS_NO_TOKEN === '1';
      if (noToken && (parsed.publicUrl || !isLoopback(parsed.host))) {
        stderr.write(`crewboss: ${noTokenWarning()}\n`);
      }
      if (noToken && (parsed.noToken || env.CREWBOSS_NO_TOKEN === '1') && env.CREWBOSS_TOKEN) {
        stderr.write('crewboss: --no-token / CREWBOSS_NO_TOKEN=1 disables the configured CREWBOSS_TOKEN\n');
      }
      const server = await startServer(config, {
        host: parsed.host, port: parsed.port, publicUrl: parsed.publicUrl,
        noToken, ui: parsed.ui, uiBase: cwd, env, stderr, ...deps.serve,
      });
      stdout.write(`crewboss serve: open ${server.url}\n`);
      stdout.write(server.uiPath ? `Serving UI from ${server.uiPath}.\n` : 'No UI configured; serving JSON API only.\n');
      stdout.write('Press Ctrl+C to stop.\n');
      await (deps.untilStopped ?? untilStopped)();
      await server.close();
      return 0;
    }
    if (parsed.command === 'memory') {
      return await runMemoryCommand(config, parsed.action, parsed.memoryArgs, { store: deps.store, stdout, env });
    }
    if (parsed.command === 'task') {
      return await runTaskCommand(config, parsed.action, parsed.taskArgs, {
        tracker: deps.tracker, store: deps.store, stdout, env, now: deps.now,
      });
    }
    const { values } = parsed;
    const resolved = resolveNotify(values.notify, env);
    const notifyOf = { notify: resolved.notify, notifySource: resolved.source };
    return await runAgent(config, parsed.persona, parsed.task, {
      size: values.size,
      mode: values.mode,
      model: values.model,
      dir: values.dir,
      allowPaid: values['allow-paid'] ?? false,
      dryRun: values['dry-run'] ?? false,
      runId: values['run-id'] ? Number(values['run-id']) : null,
      attachment: values.attachment ? path.resolve(cwd, values.attachment) : null,
      ...notifyOf,
      launch: deps.launch,
      stdout,
      stderr,
    });
  } catch (err) {
    if (err instanceof UsageError) return usageError(err);
    if (err instanceof UnsupportedError) {
      stderr.write(`crewboss: warning: ${err.message}\n`);
      return 2;
    }
    stderr.write(`crewboss: error: ${err.message}\n`);
    return 1;
  }
}
