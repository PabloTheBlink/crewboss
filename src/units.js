/** systemd user units for tick, optional task tidy, and activated mod services. */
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

export function unitName(config, entryName) {
  return `${config.unitPrefix}${entryName}`;
}

/** Render the .service (and optional .timer) for tick, tidy, or a mod service. */
export function renderUnits(config, entry, { env = process.env, nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const unit = unitName(config, entry.name);
  if (entry.service) {
    const logFile = escapeSpecifiers(path.join(config.logsDir, 'services', `${entry.name}.log`));
    const service = [
      '[Unit]',
      `Description=crewboss service ${entry.name.replace(/^service-/, '')}`,
      '',
      '[Service]',
      'Type=simple',
      // Service commands may launch detached task/team/member rounds that must survive a restart.
      'KillMode=process',
      'Restart=always',
      'RestartSec=10',
      `Environment=${quote(`PATH=${env.PATH ?? ''}`)}`,
      `Environment=${quote(`HOME=${env.HOME ?? os.homedir()}`)}`,
      `Environment=${quote(`CREWBOSS_CONFIG=${config.path}`)}`,
      `Environment=${quote(`CREWBOSS_MOD_DIR=${entry.modDir}`)}`,
      `WorkingDirectory=${escapeSpecifiers(config.root)}`,
      `ExecStart=${serviceCommand(entry, { env, nodeCommand }).map(quote).join(' ')}`,
      `StandardOutput=append:${logFile}`,
      `StandardError=append:${logFile}`,
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return { unit, service, timer: null };
  }
  const logFile = escapeSpecifiers(path.join(config.logsDir, `${entry.name}.log`));
  const execStart = [...nodeCommand, binPath, '--config', config.path,
    ...(entry.tick ? ['tick'] : ['task', 'tidy'])].map(quote).join(' ');
  const service = [
    '[Unit]',
    `Description=crewboss ${entry.tick ? 'tick' : 'task tidy'}`,
    '',
    '[Service]',
    'Type=oneshot',
    ...(entry.tick ? [
      // Tick launches detached task, member, and team runs that must survive the oneshot process exiting.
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
    `Description=crewboss ${entry.tick ? 'tick' : 'task tidy'} timer`,
    '',
    '[Timer]',
    `OnCalendar=${entry.schedule}`,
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
 * Install units for tick, optional tidy, and activated mod services, and remove any
 * leftover units with the configured prefix (including old per-routine units).
 * With uninstall, remove them all.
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
  const rendered = desired.map((entry) => [entry, renderUnits(config, entry, { env, nodeCommand, binPath })]);
  fs.mkdirSync(unitDir, { recursive: true });
  fs.mkdirSync(config.logsDir, { recursive: true });
  if (!uninstall && config.services?.length) fs.mkdirSync(path.join(config.logsDir, 'services'), { recursive: true });
  const desiredNames = new Set(desired.map((entry) => entry.name));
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
  for (const entry of desired) {
    const unit = `${unitName(config, entry.name)}.${entry.service ? 'service' : 'timer'}`;
    systemctl(['--user', 'enable', '--now', unit], { check: true });
    if (entry.service) systemctl(['--user', 'restart', unit], { check: true });
  }
  return { installed: [...desiredNames], removed };
}
