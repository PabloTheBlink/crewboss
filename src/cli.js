/** Command-line entry point for the `foreman` binary. */
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAgent } from './agent.js';
import { findConfig, loadConfig, TIER_SIZES } from './config.js';

export const USAGE = `usage: foreman [--config PATH] <command> ...

commands:
  agent <persona> "<task>" [--size small|medium|large] [--model tool:model[@effort]]
        [--dir DIR] [--allow-paid] [--dry-run] [--attachment FILE]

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

/** Run the CLI and resolve with the process exit code. */
export async function main(argv, {
  env = process.env,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  launch,
} = {}) {
  let global;
  let agentArgs;
  try {
    global = parseGlobal(argv);
    if (global.help) {
      stdout.write(USAGE);
      return 0;
    }
    if (!global.command) throw new UsageError('missing command');
    if (global.command !== 'agent') throw new UsageError(`unknown command '${global.command}'`);
    agentArgs = parseAgent(global.rest);
    if (agentArgs.help) {
      stdout.write(USAGE);
      return 0;
    }
  } catch (err) {
    stderr.write(`${USAGE}\nforeman: error: ${err.message}\n`);
    return 2;
  }

  try {
    const config = loadConfig(findConfig({ cliPath: global.configPath, env, cwd }));
    const { values } = agentArgs;
    return await runAgent(config, agentArgs.persona, agentArgs.task, {
      size: values.size,
      model: values.model,
      dir: values.dir,
      allowPaid: values['allow-paid'] ?? false,
      dryRun: values['dry-run'] ?? false,
      attachment: values.attachment ? path.resolve(cwd, values.attachment) : null,
      launch,
      stdout,
      stderr,
    });
  } catch (err) {
    stderr.write(`foreman: error: ${err.message}\n`);
    return 1;
  }
}
