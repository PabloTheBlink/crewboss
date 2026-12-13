/** One systemd user unit for the always-on serve process. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stableNodeCommand } from './node-command.js';

export const BIN_PATH = fileURLToPath(new URL('../bin/crewboss.js', import.meta.url));
export const defaultUnitDir = () => path.join(os.homedir(), '.config/systemd/user');
const escapeSpecifiers = (value) => value.replaceAll('%', '%%');
function quote(word) {
  const value = escapeSpecifiers(word);
  return /[\s"'\\]/.test(value) ? `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : value;
}
export const unitName = (config, name) => `${config.unitPrefix}${name}`;
export function renderUnits(config, { env = process.env, nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const unit = unitName(config, 'serve');
  const log = escapeSpecifiers(path.join(config.logsDir, 'serve.log'));
  const service = [
    '[Unit]', 'Description=crewboss serve', '', '[Service]', 'Type=simple', 'Restart=always', 'RestartSec=10',
    'KillMode=process', `Environment=${quote(`PATH=${env.PATH ?? ''}`)}`,
    `Environment=${quote(`HOME=${env.HOME ?? os.homedir()}`)}`,
    `Environment=${quote(`CREWBOSS_CONFIG=${config.path}`)}`,
    `WorkingDirectory=${escapeSpecifiers(config.root)}`,
    `ExecStart=${[...nodeCommand, binPath, '--config', config.path, 'serve'].map(quote).join(' ')}`,
    `StandardOutput=append:${log}`, `StandardError=append:${log}`, '', '[Install]', 'WantedBy=default.target', '',
  ].join('\n');
  return { unit, service };
}
export function runSystemctl(args, { check = true, spawn = spawnSync } = {}) {
  const result = spawn('systemctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (check && (result.error || result.status !== 0)) {
    const detail = [result.stdout, result.stderr].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n');
    const reason = result.error ? result.error.message : detail ? `exit ${result.status}: ${detail}` : `exit ${result.status}`;
    throw new Error(`systemctl ${args.join(' ')} failed: ${reason}`);
  }
  return result.status;
}
export function manageUnits(config, { uninstall = false, unitDir = defaultUnitDir(), systemctl = runSystemctl,
  env = process.env, nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const prefix = config.unitPrefix;
  fs.mkdirSync(unitDir, { recursive: true });
  fs.mkdirSync(config.logsDir, { recursive: true });
  const existing = fs.readdirSync(unitDir).filter((file) => file.startsWith(prefix) && /\.(service|timer)$/.test(file));
  const stale = existing.filter((file) => uninstall || file !== `${prefix}serve.service`);
  const removed = [...new Set(stale.map((file) => file.slice(prefix.length).replace(/\.(service|timer)$/, ''))) ].sort();
  for (const name of removed) {
    for (const ext of ['timer', 'service']) {
      if (existing.includes(`${prefix}${name}.${ext}`)) systemctl(['--user', 'disable', '--now', `${prefix}${name}.${ext}`], { check: false });
      fs.rmSync(path.join(unitDir, `${prefix}${name}.${ext}`), { force: true });
    }
  }
  if (!uninstall) {
    const { unit, service } = renderUnits(config, { env, nodeCommand, binPath });
    fs.writeFileSync(path.join(unitDir, `${unit}.service`), service);
  }
  systemctl(['--user', 'daemon-reload'], { check: true });
  if (!uninstall) {
    systemctl(['--user', 'enable', '--now', `${prefix}serve.service`], { check: true });
    systemctl(['--user', 'restart', `${prefix}serve.service`], { check: true });
  }
  return { installed: uninstall ? [] : ['serve'], removed };
}
