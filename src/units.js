/** systemd user units (.service + .timer) for enabled routines. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stableNodeCommand } from './node-command.js';
import { serviceCommand } from './service-command.js';
import { scheduledEntries, serviceEntries } from './task-schedule.js';

export const BIN_PATH = fileURLToPath(new URL('../bin/crewboss.js', import.meta.url));

export function defaultUnitDir() {
  return path.join(os.homedir(), '.config/systemd/user');
}

/** Escape systemd specifiers (%). */
function escapeSpecifiers(value) {
  return value.replaceAll('%', '%%');
}

/** Quote a word for systemd when it contains whitespace, quotes or backslashes. */
function quote(word) {
  const escaped = escapeSpecifiers(word);
  if (!/[\s"'\\]/.test(escaped)) return escaped;
  return `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function unitName(config, routineName) {
  return `${config.unitPrefix}${routineName}`;
}

/** Render the .service and .timer for one routine. */
export function renderUnits(config, routine, { env = process.env, nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const unit = unitName(config, routine.name);
  if (routine.service) {
    const logFile = escapeSpecifiers(path.join(config.logsDir, 'services', `${routine.name}.log`));
    const service = [
      '[Unit]',
      `Description=crewboss service ${routine.name.replace(/^service-/, '')}`,
      '',
      '[Service]',
      'Type=simple',
      // Service commands may launch detached duty rounds that must survive a restart.
      'KillMode=process',
      'Restart=always',
      'RestartSec=10',
      `Environment=${quote(`PATH=${env.PATH ?? ''}`)}`,
      `Environment=${quote(`HOME=${env.HOME ?? os.homedir()}`)}`,
      `Environment=${quote(`CREWBOSS_CONFIG=${config.path}`)}`,
      `Environment=${quote(`CREWBOSS_MOD_DIR=${routine.modDir}`)}`,
      `WorkingDirectory=${escapeSpecifiers(config.root)}`,
      `ExecStart=${serviceCommand(routine, { env, nodeCommand }).map(quote).join(' ')}`,
      `StandardOutput=append:${logFile}`,
      `StandardError=append:${logFile}`,
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return { unit, service, timer: null };
  }
  const logFile = escapeSpecifiers(path.join(config.logsDir, 'routines', `${routine.name}.log`));
  const execStart = [...nodeCommand, binPath, '--config', config.path,
    ...(routine.tick ? ['tick'] : routine.tidy ? ['task', 'tidy'] : ['routines', 'run', routine.name])].map(quote).join(' ');
  const service = [
    '[Unit]',
    `Description=crewboss ${routine.tick ? 'tick' : routine.tidy ? 'task tidy' : `routine ${routine.name}`}`,
    '',
    '[Service]',
    'Type=oneshot',
    ...(routine.tick ? [
      // Tick launches detached duty runs that must survive the oneshot process exiting.
      'KillMode=process',
    ] : []),
    `Environment=${quote(`PATH=${env.PATH ?? ''}`)}`,
    `Environment=${quote(`HOME=${env.HOME ?? os.homedir()}`)}`,
    `WorkingDirectory=${escapeSpecifiers(config.root)}`,
    `ExecStart=${execStart}`,
    `StandardOutput=append:${logFile}`,
    `StandardError=append:${logFile}`,
    '',
  ].join('\n');
  const timer = [
    '[Unit]',
    `Description=crewboss ${routine.tick ? 'tick' : routine.tidy ? 'task tidy' : `routine ${routine.name}`} timer`,
    '',
    '[Timer]',
    `OnCalendar=${routine.schedule}`,
    'Persistent=true',
    `Unit=${unit}.service`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
  return { unit, service, timer };
}

/** Run `systemctl args`; with check, a failure throws. */
export function runSystemctl(args, { check = true } = {}) {
  const result = spawnSync('systemctl', args, { stdio: ['ignore', 'inherit', 'inherit'] });
  if (check && (result.error || result.status !== 0)) {
    const reason = result.error ? result.error.message : `exit ${result.status}`;
    throw new Error(`systemctl ${args.join(' ')} failed: ${reason}`);
  }
  return result.status;
}

/**
 * Install units for enabled routines and remove those of disabled or deleted ones
 * (every unit with the configured prefix). With uninstall, remove them all.
 */
export function manageUnits(config, {
  uninstall = false,
  unitDir = defaultUnitDir(),
  systemctl = runSystemctl,
  env = process.env,
  nodeCommand = stableNodeCommand({ env }),
  binPath = BIN_PATH,
} = {}) {
  const prefix = config.unitPrefix;
  const desired = uninstall ? [] : [...scheduledEntries(config), ...serviceEntries(config)];
  const rendered = desired.map((routine) => [routine, renderUnits(config, routine, { env, nodeCommand, binPath })]);
  fs.mkdirSync(unitDir, { recursive: true });
  fs.mkdirSync(path.join(config.logsDir, 'routines'), { recursive: true });
  if (!uninstall && config.services?.length) fs.mkdirSync(path.join(config.logsDir, 'services'), { recursive: true });
  const desiredNames = new Set(desired.map((routine) => routine.name));
  const existing = new Set(
    fs.readdirSync(unitDir)
      .filter((file) => file.startsWith(prefix) && /\.(service|timer)$/.test(file))
      .map((file) => file.slice(prefix.length).replace(/\.(service|timer)$/, '')),
  );

  const removed = [...existing].filter((name) => !desiredNames.has(name)).sort();
  for (const name of removed) {
    systemctl(['--user', 'disable', '--now', `${prefix}${name}.${name.startsWith('service-') ? 'service' : 'timer'}`], { check: false });
    for (const ext of ['service', 'timer']) fs.rmSync(path.join(unitDir, `${prefix}${name}.${ext}`), { force: true });
  }
  for (const [, { unit, service, timer }] of rendered) {
    fs.writeFileSync(path.join(unitDir, `${unit}.service`), service, 'utf8');
    if (timer !== null) fs.writeFileSync(path.join(unitDir, `${unit}.timer`), timer, 'utf8');
  }
  systemctl(['--user', 'daemon-reload'], { check: true });
  for (const routine of desired) {
    const unit = `${unitName(config, routine.name)}.${routine.service ? 'service' : 'timer'}`;
    systemctl(['--user', 'enable', '--now', unit], { check: true });
    if (routine.service) systemctl(['--user', 'restart', unit], { check: true });
  }
  return { installed: [...desiredNames], removed };
}
