/** Command-line entry point for the `crewboss` binary. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAgent } from './agent.js';
import { localOwnerActor } from './auth.js';
import { findConfig, loadConfig, TIER_SIZES } from './config.js';
import { ConfigError, UnsupportedError } from './errors.js';
import { resolveRunId, runEventsCommand } from './events.js';
import { initWorkspace } from './init.js';
import { startMcpServer } from './mcp.js';
import { executeOperation, operationUsage, ParamsError, parseCliOperation } from './operations.js';
import { PERSONA_MODES } from './personas.js';
import { LOG_NAME, logPresenceError, PRESENCE_ACTIONS, runPresenceCommand } from './presence.js';
import { memberView, syncConfigTasks, taskView, teamView } from './recurring.js';
import { runMember, runRecurringTask, runTeam } from './round.js';
import { manageSchedules } from './schedule.js';
import { exposureWarning, startServer } from './server.js';
import { resolveNotify } from './session.js';
import { isRecurringTask, NOTIFY_KINDS, openStore } from './store.js';
import { withMemoryStore } from './memory-store.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const USAGE = `usage: crewboss [--config PATH] [--version|-v] <command> ...

cli-only commands (local process, hooks, or service lifecycle; not in MCP or HTTP):
  init [--dir DIR] [--team NAME] [--goal TEXT] [--user NAME] [--channel SOURCE] [--install] [--interactive|-i] [--force] [--json]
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
  install | uninstall                                                         (one serve service; restarts serve)
  task run <id> [--dry-run] [--json]
  team run <id> [--dry-run] [--json]
  member run <id> [--dry-run] [--json]
  serve
  mcp [--user NAME | --token TOKEN | --permission-prompt]                     (stdio MCP server)

registry commands (shared with MCP and HTTP; generated from src/operations.js):
${operationUsage()}

All tasks (one-off and recurring) live in the store with 8-hex IDs (config/mod recurring tasks also match by name).
The local CLI acts as owner (filesystem access = owner). Create the first user with: crewboss user add <name> --role owner.
Memory scopes: global (default for add), persona:<name>, project:<id>, task:<id>, team:<id>, member:<id>.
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
  'resume-session': { type: 'string' },
  steer: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};
const CLI_ONLY_EVENTS = ['notify', 'inbox', 'events'];
const EVENTS_SPECS = {
  notify: { positionals: ['message'], options: ['kind', 'run'], flags: ['json'] },
  inbox: { positionals: [], options: ['run'], flags: ['json'] },
  events: { positionals: [], options: ['since', 'run', 'limit', 'session'], flags: ['follow', 'all', 'all-sessions', 'json'] },
};
const EXTRA_GROUP_ACTIONS = {
  task: ['run'],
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
    if (arg === '-v' || arg === '--version') return { version: true };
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
    options: {
      dir: { type: 'string' },
      team: { type: 'string' },
      goal: { type: 'string' },
      user: { type: 'string' },
      channel: { type: 'string' },
      install: { type: 'boolean' },
      interactive: { type: 'boolean', short: 'i' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('init takes no positional arguments');
  for (const key of ['dir', 'team', 'goal', 'user', 'channel']) {
    if (values[key] !== undefined && !values[key].trim()) throw new UsageError(`--${key} must not be empty`);
  }
  return {
    initArgs: {
      dir: values.dir,
      team: values.team?.trim(),
      goal: values.goal?.trim(),
      user: values.user?.trim(),
      channel: values.channel?.trim(),
      install: Boolean(values.install),
      interactive: Boolean(values.interactive),
      force: Boolean(values.force),
      json: Boolean(values.json),
    },
  };
}

function parseInstall(command, rest) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: { help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError(`${command} takes no arguments`);
  return { uninstall: command === 'uninstall' };
}

function parseTaskRun(rest) {
  const [, ...args] = rest;
  const { values, positionals } = parseArgs({
    args,
    options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new UsageError('task run needs <id>');
  return { taskId: positionals[0], dryRun: Boolean(values['dry-run']), json: Boolean(values.json) };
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

function promptConfirm({ stdin, stderr, action }) {
  if (!stdin?.isTTY) throw new Error('confirmation requires a TTY; use --yes to proceed');
  stderr.write(`${action}? [y/N] `);
  return new Promise((resolve) => {
    let answer = '';
    const onData = (chunk) => {
      answer += chunk;
      if (!answer.includes('\n') && !answer.includes('\r')) return;
      stdin.off('data', onData);
      resolve(/^y(?:es)?$/i.test(answer.trim()));
    };
    stdin.on('data', onData);
    stdin.once('end', () => resolve(false));
    stdin.resume?.();
  });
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
    args: rest, options: { help: { type: 'boolean', short: 'h' } },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('serve takes no arguments');
  return {};
}

function parseMcp(rest) {
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      user: { type: 'string' },
      token: { type: 'string' },
      'permission-prompt': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true, strict: true,
  });
  if (values.help) return { help: true };
  if (positionals.length) throw new UsageError('mcp takes no positional arguments');
  if (values.user && values.token) throw new UsageError('mcp: use either --user or --token, not both');
  return {
    mcpArgs: {
      user: values.user ?? null,
      token: values.token ?? null,
      permissionPrompt: Boolean(values['permission-prompt']),
    },
  };
}

function untilStopped() {
  return new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

function parseCommand(argv) {
  const global = parseGlobal(argv);
  if (global.help || global.version) return global;
  if (!global.command) throw new UsageError('missing command');
  const op = parseCliOperation(global.command, global.rest, { extraGroupActions: EXTRA_GROUP_ACTIONS });
  if (op) return { ...global, ...op };
  if (global.command === 'init') return { ...global, ...parseInit(global.rest) };
  if (global.command === 'agent') return { ...global, ...parseAgent(global.rest) };
  if (global.command === 'install' || global.command === 'uninstall') {
    return { ...global, ...parseInstall(global.command, global.rest) };
  }
  if (global.command === 'task') return { ...global, ...parseTaskRun(global.rest) };
  if (global.command === 'team') return { ...global, ...parseTeamRun(global.rest) };
  if (global.command === 'member') return { ...global, ...parseMemberRun(global.rest) };
  if (global.command === 'serve') return { ...global, ...parseServe(global.rest) };
  if (global.command === 'mcp') return { ...global, ...parseMcp(global.rest) };
  if (global.command === 'presence') return { ...global, ...parsePresence(global.rest) };
  if (CLI_ONLY_EVENTS.includes(global.command)) return { ...global, ...parseEvents(global.command, global.rest) };
  throw new UsageError(`unknown command '${global.command}'`);
}

async function runCliOperation(config, parsed, { cwd, env, stdin, stdout, stderr, deps, configPath, configError }) {
  const { operation, operationInput, operationJson } = parsed;
  const needMode = typeof operation.needsStore === 'function' ? operation.needsStore(operationInput) : operation.needsStore;
  const openLocalStore = needMode === false || !config ? false : deps.store === undefined;
  const db = openLocalStore ? openStore(config.root, { reap: !env.CREWBOSS_RUN_ID }) : deps.store;
  const operationStore = db ? withMemoryStore(db, config, { env, spawn: deps.memorySpawn ?? nodeSpawn }) : db;
  try {
    const currentDate = () => {
      const value = deps.now ? deps.now() : Date.now();
      return value instanceof Date ? value : new Date(value);
    };
    const now = currentDate();
    if (db && config) syncConfigTasks(db, config, now);
    const activeOperation = operation;
    const input = operationInput;
    const opCtx = {
      config,
      configPath,
      configError,
      cwd,
      store: operationStore,
      syncExtensions: deps.syncExtensions,
      syncSpawn: deps.syncSpawn,
      syncKill: deps.syncKill,
      spawn: deps.spawn ?? nodeSpawn,
      spawnTeam: deps.spawnTeam,
      spawnTask: deps.spawnTask,
      spawnMember: deps.spawnMember,
      kill: deps.kill,
      isAlive: deps.isAlive,
      stopGraceMs: deps.stopGraceMs,
      sleep: deps.sleep,
      getRunner: deps.getRunner,
      git: deps.git,
      fetch: deps.fetch,
      lock: deps.lock,
      which: deps.which,
      platform: deps.platform,
      unitDir: deps.unitDir,
      agentsDir: deps.agentsDir,
      binPath: deps.binPath,
      checkWritable: deps.checkWritable,
      env,
      stderr,
      actor: localOwnerActor(env),
      now,
      nowIso: now.toISOString(),
      clock: currentDate,
      trimTaskFields: false,
    };
    let result = await executeOperation(activeOperation.mcp, input, opCtx);
    if (activeOperation.cli.confirmPrompt && input.confirm !== true && result?.status === 'plan') {
      if (!operationJson) stdout.write(activeOperation.cli.format(result, input, opCtx));
      const confirmed = await promptConfirm({ stdin, stderr, action: activeOperation.cli.confirmPrompt });
      if (!confirmed) {
        const cancelled = { status: 'cancelled' };
        stdout.write(operationJson ? `${JSON.stringify(cancelled, null, 2)}\n` : activeOperation.cli.format(cancelled, input, opCtx));
        return 0;
      }
      opCtx.alreadyReviewed = true;
      result = await executeOperation(activeOperation.mcp, { ...input, confirm: true }, opCtx);
    }
    stdout.write(operationJson ? `${JSON.stringify(result, null, 2)}\n` : activeOperation.cli.format(result, input, opCtx));
    return activeOperation.cli.exitCode ? activeOperation.cli.exitCode(result, input) : 0;
  } finally {
    operationStore?.closeMemoryProvider?.();
    if (openLocalStore && db) db.close();
  }
}

function runInstallCommand(config, uninstall, deps) {
  const { stdout } = deps;
  const { scheduler, installed, removed } = manageSchedules(config, {
    uninstall,
    platform: deps.platform, unitDir: deps.unitDir, systemctl: deps.systemctl,
    agentsDir: deps.agentsDir, launchctl: deps.launchctl, uid: deps.uid,
  });
  for (const name of removed) stdout.write(`removed ${config.unitPrefix}${name} (${scheduler})\n`);
  for (const name of installed) stdout.write(`installed ${config.unitPrefix}${name} (${scheduler})\n`);
  return 0;
}

/**
 * Run the CLI and resolve with the process exit code: 0 ok, 1 runtime error, 2 usage error.
 * The extra options inject collaborators for tests (launch, syncExtensions, collect, which, systemctl, unitDir).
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
  if (parsed.version) {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (parsed.command === 'presence') {
    return runPresenceCommand(parsed.presenceArgs, { configPath: parsed.configPath, env, cwd, stdin, store: deps.store, now: deps.now });
  }

  try {
    if (parsed.command === 'init') {
      return await initWorkspace(parsed.initArgs, { cwd, env, stdin, stdout, stderr, ...deps });
    }
    // Before the config: an agent without a run should be told that, not about a missing config.
    if (parsed.command === 'notify' || parsed.command === 'inbox') resolveRunId(parsed.eventsArgs.run, env);
    if (parsed.command === 'operation' && parsed.operation.allowInvalidConfig) {
      let configPath = null;
      let config = null;
      let configError = null;
      try {
        configPath = findConfig({ cliPath: parsed.configPath, env, cwd });
        config = loadConfig(configPath, { skipMods: true });
      } catch (err) {
        if (err instanceof ConfigError) configError = err.message;
        else throw err;
      }
      return await runCliOperation(config, parsed, { cwd, env, stdin, stdout, stderr, deps, configPath, configError });
    }
    const skipMods = parsed.command === 'operation' && parsed.operation.skipMods === true;
    const config = loadConfig(findConfig({ cliPath: parsed.configPath, env, cwd }), { skipMods });
    if (parsed.command === 'operation') {
      return await runCliOperation(config, parsed, { cwd, env, stdin, stdout, stderr, deps, configPath: config.path, configError: null });
    }
    if (parsed.command === 'mcp') {
      await startMcpServer(config, {
        stdin, stdout, stderr, env, spawn: deps.spawn, store: deps.store,
        syncExtensions: deps.syncExtensions, syncSpawn: deps.syncSpawn, syncKill: deps.syncKill,
        ...(parsed.mcpArgs ?? {}),
      });
      return 0;
    }
    if (CLI_ONLY_EVENTS.includes(parsed.command)) {
      const follow = parsed.command === 'events' && parsed.eventsArgs.follow;
      return await runEventsCommand(config, parsed.command, parsed.eventsArgs, {
        store: deps.store, stdout, stderr, env,
        ...(follow ? { stopped: (deps.untilStopped ?? untilStopped)(), pollMs: deps.pollMs } : {}),
      });
    }
    if (parsed.command === 'install' || parsed.command === 'uninstall') {
      return runInstallCommand(config, parsed.uninstall, { ...deps, stdout, stderr });
    }
    if (parsed.command === 'task') {
      const db = deps.store ?? openStore(config.root);
      try {
        syncConfigTasks(db, config);
        const task = db.getTask(parsed.taskId);
        if (!task) throw new Error(`task not found: ${parsed.taskId}`);
        if (!isRecurringTask(task)) throw new Error(`task ${task.id} is not a recurring task`);
        if (parsed.dryRun) return await runRecurringTask(config, task, { ...deps, store: db, dryRun: true, stdout, stderr });
        const code = await runRecurringTask(config, task, { ...deps, store: db, stdout: parsed.json ? { write() {} } : stdout, stderr });
        if (parsed.json) stdout.write(`${JSON.stringify(taskView(db, task.id, { logsDir: config.logsDir }), null, 2)}\n`);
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
      const { host } = config.server;
      const warning = exposureWarning(host);
      if (warning) stderr.write(`crewboss: ${warning}\n`);
      const server = await startServer(config, {
        env, stderr, ...deps.serve,
      });
      if (server.needsBootstrap) {
        stderr.write('crewboss serve: no users configured; API access is refused until you create an owner:\n');
        stderr.write('  crewboss user add <name> --role owner\n');
      }
      stdout.write(`crewboss serve: open ${server.url}\n`);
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
      parentRunId: env.CREWBOSS_RUN_ID ? Number(env.CREWBOSS_RUN_ID) : null,
      resumeSession: values['resume-session'] || null,
      steer: Boolean(values.steer),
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
