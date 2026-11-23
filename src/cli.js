/** Command-line entry point for the `foreman` binary. */
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAgent } from './agent.js';
import { findConfig, loadConfig, TIER_SIZES } from './config.js';
import { listRoutines, runRoutine } from './routines.js';
import { manageUnits } from './units.js';

export const USAGE = `usage: foreman [--config PATH] <command> ...

commands:
  agent <persona> "<task>" [--size small|medium|large] [--model tool:model[@effort]]
        [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]
  routines list
  routines run <name> [--dry-run]
  routines install | uninstall

The config is read from --config, then $FOREMAN_CONFIG, then ./foreman.json.
`;

const AGENT_OPTIONS = {
  size: { type: 'string' },
  model: { type: 'string' },
  dir: { type: 'string' },
  'allow-paid': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  attachment: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};
const ROUTINE_ACTIONS = ['list', 'run', 'install', 'uninstall'];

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
  return { persona: positionals[0], task: positionals[1], values };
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

function parseCommand(argv) {
  const global = parseGlobal(argv);
  if (global.help) return global;
  if (!global.command) throw new UsageError('missing command');
  if (global.command === 'agent') return { ...global, ...parseAgent(global.rest) };
  if (global.command === 'routines') return { ...global, ...parseRoutines(global.rest) };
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
  const { installed, removed } = manageUnits(config, {
    uninstall: parsed.action === 'uninstall',
    unitDir: deps.unitDir,
    systemctl: deps.systemctl,
  });
  for (const name of removed) stdout.write(`removed ${config.unitPrefix}${name}\n`);
  for (const name of installed) stdout.write(`installed ${config.unitPrefix}${name}\n`);
  return 0;
}

/**
 * Run the CLI and resolve with the process exit code: 0 ok, 1 runtime error, 2 usage error.
 * The extra options inject collaborators for tests (launch, tracker, collect, which, systemctl, unitDir).
 */
export async function main(argv, {
  env = process.env,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  ...deps
} = {}) {
  const usageError = (err) => {
    stderr.write(`${USAGE}\nforeman: error: ${err.message}\n`);
    return 2;
  };
  let parsed;
  try {
    parsed = parseCommand(argv);
  } catch (err) {
    return usageError(err);
  }
  if (parsed.help) {
    stdout.write(USAGE);
    return 0;
  }

  try {
    const config = loadConfig(findConfig({ cliPath: parsed.configPath, env, cwd }));
    if (parsed.command === 'routines') {
      return await runRoutinesCommand(config, parsed, { ...deps, stdout, stderr });
    }
    const { values } = parsed;
    return await runAgent(config, parsed.persona, parsed.task, {
      size: values.size,
      model: values.model,
      dir: values.dir,
      allowPaid: values['allow-paid'] ?? false,
      dryRun: values['dry-run'] ?? false,
      attachment: values.attachment ? path.resolve(cwd, values.attachment) : null,
      launch: deps.launch,
      stdout,
      stderr,
    });
  } catch (err) {
    if (err instanceof UsageError) return usageError(err);
    stderr.write(`foreman: error: ${err.message}\n`);
    return 1;
  }
}
