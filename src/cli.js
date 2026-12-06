/** Command-line entry point for the `crewboss` binary. */
import { spawn as nodeSpawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAgent } from './agent.js';
import { findConfig, loadConfig, TIER_SIZES } from './config.js';
import { dutyView, memberView, runDuty, runMember, runTeam, teamView, tick } from './duties.js';
import { TrackerError, UnsupportedError } from './errors.js';
import { resolveRunId, runEventsCommand } from './events.js';
import { initWorkspace } from './init.js';
import { startMcpServer } from './mcp.js';
import { runModCommand } from './mods.js';
import { executeOperation, OPERATION_BY_MCP, operationUsage, ParamsError, parseCliOperation } from './operations.js';
import { PERSONA_MODES } from './personas.js';
import { LOG_NAME, logPresenceError, PRESENCE_ACTIONS, runPresenceCommand } from './presence.js';
import { runRoutine } from './routines.js';
import { manageSchedules } from './schedule.js';
import {
  DEFAULT_HOST, DEFAULT_PORT, exposureWarning, isLoopback, isWildcard, noTokenWarning, parsePublicUrl, startServer,
} from './server.js';
import { resolveNotify } from './session.js';
import { NOTIFY_KINDS, openStore } from './store.js';
import { makeTracker } from './trackers/index.js';

export const USAGE = `usage: crewboss [--config PATH] <command> ...

commands:
  init [--dir DIR] [--force] [--json]
  agent <persona> "<task>" [--member NAME] [--size small|medium|large] [--mode read|write]
        [--model tool:model[@effort]] [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
        [--notify SESSION] [--run-id ID] (reserved run)
        (with --member <name>, <persona> may be omitted to use the member's role)
        (--notify defaults to $CREWBOSS_NOTIFY, else uds:$CLAUDE_CODE_MESSAGING_SOCKET, unless run inside an agent)
  notify [--kind blocked|question|note] [--run ID] [--json] "<message>"      (for agents: tell whoever launched you)
  inbox [--run ID] [--json]                                                  (for agents: read their messages)
  events [--follow] [--since ID] [--run ID] [--session ADDR | --all-sessions] [--all] [--limit N] [--json]
                                                                              (for the launcher: watch the agents of this session)
  presence busy|idle|gone [--session NAME] [--label TEXT] [--cwd DIR]        (for main session hooks)
  routines run <name> [--dry-run]
  routines install | uninstall
  duty run <id> [--dry-run] [--json]
  team run <id> [--dry-run] [--json]
  member run <id> [--dry-run] [--json]
  tick
  mod add <source> [--ref REF] [--yes] [--json]
  mod search [query] [--json] [--limit N]
  mod list [--json]
  mod update <name> [--ref REF] [--yes] [--json]
  mod remove <name> [--yes]
  mod install [--json]
  serve [--port 4317] [--host 127.0.0.1] [--public-url URL] [--ui DIR] [--no-token]
        (--public-url is required with --host 0.0.0.0 or ::)
  mcp                                                                         (stdio MCP server)

operations (shared with MCP and HTTP; generated from src/operations.js):
${operationUsage()}

Memory scopes: global (default for add), persona:<name>, project:<id>, routine:<name>, duty:<id>, team:<id>, member:<id>.
presence is silent and always exits 0 (errors go to <logs_dir>/presence.log); the session is --session, else
uds:$CLAUDE_CODE_MESSAGING_SOCKET, else claude-<first 8 characters of session_id> read from the hook JSON on stdin;
the main session label is --label, else <cwd folder>·<short id>; with $CREWBOSS_RUN_ID it does nothing.
notify and inbox use $CREWBOSS_RUN_ID and $CREWBOSS_CONFIG, which crewboss sets for the agents it launches.
The config is read from --config, then $CREWBOSS_CONFIG, then ./crewboss.json.
`;

class UsageError extends Error {}

const AGENT_OPTIONS = {
  member: { type: 'string' },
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
const CLI_ONLY_EVENTS = ['notify', 'inbox', 'events'];
const EVENTS_SPECS = {
  notify: { positionals: ['message'], options: ['kind', 'run'], flags: ['json'] },
  inbox: { positionals: [], options: ['run'], flags: ['json'] },
  events: { positionals: [], options: ['since', 'run', 'limit', 'session'], flags: ['follow', 'all', 'all-sessions', 'json'] },
};
const EXTRA_GROUP_ACTIONS = {
  routines: ['run', 'install', 'uninstall'],
  duty: ['run'],
  team: ['run'],
  member: ['run'],
  presence: PRESENCE_ACTIONS,
};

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
  if (values.size && !TIER_SIZES.includes(values.size)) throw new UsageError(`--size must be one of ${TIER_SIZES.join(', ')}`);
  if (values.mode && !PERSONA_MODES.includes(values.mode)) throw new UsageError(`--mode must be one of ${PERSONA_MODES.join(', ')}`);
  if (values['run-id'] !== undefined && !/^[1-9][0-9]*$/.test(values['run-id'])) throw new UsageError('--run-id must be a positive integer');
  if (values.member !== undefined) {
    if (!values.member.trim()) throw new UsageError('--member must not be empty');
    if (positionals.length === 1) return { persona: null, task: positionals[0], member: values.member.trim(), values };
    if (positionals.length === 2) return { persona: positionals[0], task: positionals[1], member: values.member.trim(), values };
    throw new UsageError('agent --member needs "<task>" (or <persona> "<task>")');
  }
  if (positionals.length !== 2) throw new UsageError('agent needs <persona> and "<task>"');
  return { persona: positionals[0], task: positionals[1], member: null, values };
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
  const options = action === 'run'
    ? { 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
    : { help: { type: 'boolean', short: 'h' } };
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (values.help) return { help: true };
  if (action === 'run' && positionals.length !== 1) throw new UsageError('routines run needs <name>');
  if (action !== 'run' && positionals.length) throw new UsageError(`routines ${action} takes no arguments`);
  return { action, name: positionals[0], dryRun: values['dry-run'] ?? false };
}

function parseDutyRun(rest) {
  const [, ...args] = rest;
  const { values, positionals } = parseArgs({
    args,
    options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new UsageError('duty run needs <id>');
  return { dutyId: positionals[0], dryRun: Boolean(values['dry-run']), json: Boolean(values.json) };
}

function parseTeamRun(rest) {
  const [, ...args] = rest;
  const { values, positionals } = parseArgs({
    args,
    options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new UsageError('team run needs <id>');
  return { teamId: positionals[0], dryRun: Boolean(values['dry-run']), json: Boolean(values.json) };
}

function parseMemberRun(rest) {
  const [, ...args] = rest;
  const { values, positionals } = parseArgs({
    args,
    options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new UsageError('member run needs <id>');
  return { memberId: positionals[0], dryRun: Boolean(values['dry-run']), json: Boolean(values.json) };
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
  if (eventsArgs.limit !== undefined && !/^[1-9][0-9]*$/.test(eventsArgs.limit)) throw new UsageError('--limit must be a positive integer');
  return { eventsAction: action, eventsArgs };
}

/** presence: lenient, because a hook must never fail; anything odd is reported as `invalid` and logged. */
function parsePresence(rest) {
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { session: { type: 'string' }, label: { type: 'string' }, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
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
      port: { type: 'string' }, host: { type: 'string' }, 'public-url': { type: 'string' },
      ui: { type: 'string' }, 'no-token': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('serve takes no arguments');
  const port = values.port ?? String(DEFAULT_PORT);
  if (!/^[0-9]+$/.test(port) || Number(port) > 65535) throw new UsageError('--port must be a number between 0 and 65535');
  const host = values.host ?? DEFAULT_HOST;
  if (!host.trim() || /[\s/]/.test(host)) throw new UsageError('--host must be a host name or address');
  const publicUrl = values['public-url'] ?? null;
  if (publicUrl !== null) {
    try { parsePublicUrl(publicUrl); }
    catch (err) { throw new UsageError(`--public-url: ${err.message}`); }
  } else if (isWildcard(host)) {
    throw new UsageError(`--host ${host} listens on every interface; add --public-url with the address people will open, `
      + `e.g. --public-url http://192.168.1.10:${port}`);
  }
  return { port: Number(port), host, publicUrl, ui: values.ui, noToken: values['no-token'] ?? false };
}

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
  const op = parseCliOperation(global.command, global.rest, { extraGroupActions: EXTRA_GROUP_ACTIONS });
  if (op) return { ...global, ...op };
  if (global.command === 'init') return { ...global, ...parseInit(global.rest) };
  if (global.command === 'agent') return { ...global, ...parseAgent(global.rest) };
  if (global.command === 'routines') return { ...global, ...parseRoutines(global.rest) };
  if (global.command === 'duty') return { ...global, ...parseDutyRun(global.rest) };
  if (global.command === 'team') return { ...global, ...parseTeamRun(global.rest) };
  if (global.command === 'member') return { ...global, ...parseMemberRun(global.rest) };
  if (global.command === 'tick') {
    if (global.rest.length) throw new UsageError('tick takes no arguments');
    return global;
  }
  if (global.command === 'mod') return { ...global, ...parseMod(global.rest) };
  if (global.command === 'serve') return { ...global, ...parseServe(global.rest) };
  if (global.command === 'mcp') {
    if (global.rest.length) throw new UsageError('mcp takes no arguments');
    return global;
  }
  if (global.command === 'presence') return { ...global, ...parsePresence(global.rest) };
  if (CLI_ONLY_EVENTS.includes(global.command)) return { ...global, ...parseEvents(global.command, global.rest) };
  throw new UsageError(`unknown command '${global.command}'`);
}

async function runCliOperation(config, parsed, { env, stdout, stderr, deps }) {
  const { operation, operationInput, operationRef, operationJson } = parsed;
  const openLocalStore = operation.needsStore === false
    ? false
    : operation.needsStore === 'local-tracker'
      ? (!deps.tracker && deps.store === undefined && config.tracker.type === 'local')
      : deps.store === undefined;
  const db = openLocalStore ? openStore(config.root, { reap: !env.CREWBOSS_RUN_ID }) : deps.store;
  try {
    let activeTracker = deps.tracker ?? null;
    const tracker = () => {
      activeTracker ??= makeTracker(config.tracker, config.root, { store: db });
      return activeTracker;
    };
    const taskTracker = () => {
      const active = tracker();
      if (!['listTasks', 'getTask', 'updateTask', 'commentTask'].every((m) => typeof active[m] === 'function')) {
        throw new TrackerError(`the ${config.tracker.type} tracker does not support the task commands; use the local tracker or a command plugin`);
      }
      return active;
    };
    const listProjects = () => {
      const active = tracker();
      return typeof active.listProjects === 'function' ? active.listProjects() : [];
    };
    const currentDate = () => {
      const value = deps.now ? deps.now() : Date.now();
      return value instanceof Date ? value : new Date(value);
    };
    const now = currentDate();
    let activeOperation = operation;
    let input = operationInput;
    if (operationRef !== null) {
      const target = db.ownerForRef(operationRef);
      if (!target || (target.owner_kind !== 'duty' && target.owner_kind !== 'team')) {
        throw new Error(`message ref not found: ${operationRef}`);
      }
      activeOperation = OPERATION_BY_MCP.get(target.owner_kind === 'team' ? 'team_say' : 'duty_say');
      input = { ...input, id: target.owner_id };
    }
    const opCtx = {
      config,
      store: db,
      taskTracker,
      listProjects,
      spawn: deps.spawn ?? nodeSpawn,
      spawnTeam: deps.spawnTeam,
      spawnDuty: deps.spawnDuty,
      spawnMember: deps.spawnMember,
      lock: deps.lock,
      env,
      stderr,
      now,
      nowIso: now.toISOString(),
      clock: currentDate,
      trimTaskFields: false,
    };
    const result = await executeOperation(activeOperation.mcp, input, opCtx);
    stdout.write(operationJson ? `${JSON.stringify(result, null, 2)}\n` : activeOperation.cli.format(result, input, opCtx));
    return 0;
  } finally {
    if (openLocalStore && db) db.close();
  }
}

async function runRoutinesCommand(config, parsed, deps) {
  const { stdout } = deps;
  if (parsed.action === 'run') {
    const routine = config.routines.find((r) => r.name === parsed.name);
    if (!routine) throw new UsageError(`unknown routine: ${parsed.name}`);
    return runRoutine(config, routine, {
      dryRun: parsed.dryRun, tracker: deps.tracker, launch: deps.launch, collect: deps.collect,
      which: deps.which, stdout, stderr: deps.stderr,
    });
  }
  const { scheduler, installed, removed } = manageSchedules(config, {
    uninstall: parsed.action === 'uninstall',
    platform: deps.platform, unitDir: deps.unitDir, systemctl: deps.systemctl,
    agentsDir: deps.agentsDir, launchctl: deps.launchctl, uid: deps.uid,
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
    if (parsed.command === 'operation') {
      return await runCliOperation(config, parsed, { env, stdout, stderr, deps });
    }
    if (parsed.command === 'mod') {
      return await runModCommand(config, parsed.modAction, parsed.modArgs,
        { cwd, stdin, stdout, stderr, spawn: deps.spawn, git: deps.git, lock: deps.lock, fetch: deps.fetch, env });
    }
    if (parsed.command === 'mcp') {
      await startMcpServer(config, { stdin, stdout, stderr, env, spawn: deps.spawn, store: deps.store, tracker: deps.tracker });
      return 0;
    }
    if (CLI_ONLY_EVENTS.includes(parsed.command)) {
      const follow = parsed.command === 'events' && parsed.eventsArgs.follow;
      return await runEventsCommand(config, parsed.command, parsed.eventsArgs, {
        store: deps.store, stdout, stderr, env,
        ...(follow ? { stopped: (deps.untilStopped ?? untilStopped)(), pollMs: deps.pollMs } : {}),
      });
    }
    if (parsed.command === 'routines') {
      return await runRoutinesCommand(config, parsed, { ...deps, stdout, stderr });
    }
    if (parsed.command === 'tick') return await tick(config, { ...deps, env, stdout, stderr });
    if (parsed.command === 'duty') {
      const db = deps.store ?? openStore(config.root);
      try {
        const duty = db.getDuty(parsed.dutyId);
        if (!duty) throw new Error(`duty not found: ${parsed.dutyId}`);
        if (parsed.dryRun) return await runDuty(config, duty, { ...deps, store: db, dryRun: true, stdout, stderr });
        const code = await runDuty(config, duty, { ...deps, store: db, stdout: parsed.json ? { write() {} } : stdout, stderr });
        if (parsed.json) stdout.write(`${JSON.stringify(dutyView(db, duty.id), null, 2)}\n`);
        return code;
      } finally { if (!deps.store) db.close(); }
    }
    if (parsed.command === 'team') {
      const db = deps.store ?? openStore(config.root);
      try {
        const team = db.getTeam(parsed.teamId);
        if (!team) throw new Error(`team not found: ${parsed.teamId}`);
        if (parsed.dryRun) return await runTeam(config, team, { ...deps, store: db, dryRun: true, stdout, stderr });
        const code = await runTeam(config, team, { ...deps, store: db, stdout: parsed.json ? { write() {} } : stdout, stderr });
        if (parsed.json) stdout.write(`${JSON.stringify(teamView(db, team.id), null, 2)}\n`);
        return code;
      } finally { if (!deps.store) db.close(); }
    }
    if (parsed.command === 'member') {
      const db = deps.store ?? openStore(config.root);
      try {
        const member = db.getMember(parsed.memberId);
        if (!member) throw new Error(`member not found: ${parsed.memberId}`);
        if (parsed.dryRun) return await runMember(config, member, { ...deps, store: db, dryRun: true, stdout, stderr });
        const code = await runMember(config, member, { ...deps, store: db, stdout: parsed.json ? { write() {} } : stdout, stderr });
        if (parsed.json) stdout.write(`${JSON.stringify(memberView(db, member.id), null, 2)}\n`);
        return code;
      } finally { if (!deps.store) db.close(); }
    }
    if (parsed.command === 'serve') {
      const warning = exposureWarning(parsed.host);
      if (warning) stderr.write(`crewboss: ${warning}\n`);
      const noToken = parsed.noToken || env.CREWBOSS_NO_TOKEN === '1';
      if (noToken && (parsed.publicUrl || !isLoopback(parsed.host))) stderr.write(`crewboss: ${noTokenWarning()}\n`);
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
    const { values } = parsed;
    const resolved = resolveNotify(values.notify, env);
    return await runAgent(config, parsed.persona, parsed.task, {
      member: parsed.member ?? null,
      size: values.size, mode: values.mode, model: values.model, dir: values.dir,
      allowPaid: values['allow-paid'] ?? false, dryRun: values['dry-run'] ?? false,
      runId: values['run-id'] ? Number(values['run-id']) : null,
      attachment: values.attachment ? path.resolve(cwd, values.attachment) : null,
      notify: resolved.notify, notifySource: resolved.source,
      launch: deps.launch, store: deps.store, stdout, stderr,
    });
  } catch (err) {
    if (err instanceof ParamsError || err instanceof UsageError) return usageError(err);
    if (err instanceof UnsupportedError) {
      stderr.write(`crewboss: warning: ${err.message}\n`);
      return 2;
    }
    stderr.write(`crewboss: error: ${err.message}\n`);
    return 1;
  }
}
