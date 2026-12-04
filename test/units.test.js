import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { manageUnits, renderUnits } from '../src/units.js';
import { ROUTINE, makeRoutineWorkspace, tmpDir } from './helpers.js';

const ENV = { PATH: '/tools/bin:/usr/bin', HOME: '/home/test' };
const PATHS = { env: ENV, nodeCommand: ['/usr/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };

function setup(routines = [ROUTINE], config = {}) {
  const ws = makeRoutineWorkspace(routines, config);
  return { ...ws, config: loadConfig(ws.configPath), unitDir: tmpDir() };
}

function fakeSystemctl() {
  const calls = [];
  const systemctl = (args, opts) => { calls.push([args.join(' '), opts.check]); return 0; };
  systemctl.calls = calls;
  return systemctl;
}

test('renders the service and timer for a routine', () => {
  const { root, configPath, config } = setup();
  const { unit, service, timer } = renderUnits(config, config.routines[0], PATHS);
  const log = path.join(root, 'logs/crewboss/routines/audit.log');
  assert.equal(unit, 'crewboss-audit');
  assert.equal(service, [
    '[Unit]',
    'Description=crewboss routine audit',
    '',
    '[Service]',
    'Type=oneshot',
    'Environment=PATH=/tools/bin:/usr/bin',
    'Environment=HOME=/home/test',
    `WorkingDirectory=${root}`,
    `ExecStart=/usr/bin/node /opt/crewboss/bin/crewboss.js --config ${configPath} routines run audit`,
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    '',
  ].join('\n'));
  assert.equal(timer, [
    '[Unit]',
    'Description=crewboss routine audit timer',
    '',
    '[Timer]',
    'OnCalendar=hourly',
    'Persistent=true',
    'Unit=crewboss-audit.service',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n'));
});

test('tick unit lets detached duty runs outlive the oneshot process', () => {
  const { config } = setup();
  const tick = { name: 'tick', tick: true, schedule: '*-*-* *:00/5:00' };
  assert.match(renderUnits(config, tick, PATHS).service, /^KillMode=process$/m);
});

test('mod service unit lets detached duty runs survive a service restart', () => {
  const { config } = setup();
  const entry = { name: 'service-alpha-listen', service: true, modDir: config.root, command: ['/opt/worker'] };
  assert.match(renderUnits(config, entry, PATHS).service, /^KillMode=process$/m);
});

test('renders a mod service with resolved argv, restart policy and no timer', () => {
  const { config, root, configPath } = setup();
  const modDir = path.join(root, '.crewboss/mods/alpha');
  const entry = { name: 'service-alpha-listen', service: true, modDir, command: ['node', path.join(modDir, 'listen.mjs')] };
  const rendered = renderUnits(config, entry, PATHS);
  assert.equal(rendered.timer, null);
  for (const line of ['Type=simple', 'Restart=always', 'RestartSec=10', `Environment=CREWBOSS_CONFIG=${configPath}`,
    `Environment=CREWBOSS_MOD_DIR=${modDir}`, `WorkingDirectory=${root}`,
    `ExecStart=/usr/bin/node ${path.join(modDir, 'listen.mjs')}`, 'WantedBy=default.target',
    'Description=crewboss service alpha-listen']) assert.ok(rendered.service.includes(line));
});

test('service node uses stableNodeCommand fallback in a unit', () => {
  const { config } = setup();
  const entry = { name: 'service-alpha-listen', service: true, modDir: config.root, command: ['node', '/mod/listen.js'] };
  const { service } = renderUnits(config, entry, { env: { PATH: '/missing' } });
  assert.match(service, /^ExecStart=\/usr\/bin\/env node \/mod\/listen\.js$/m);
});

test('service bare executable uses the first executable on the stored PATH in a unit', () => {
  const { config } = setup();
  const first = tmpDir();
  const second = tmpDir();
  fs.writeFileSync(path.join(first, 'worker'), 'no');
  fs.writeFileSync(path.join(second, 'worker'), 'yes', { mode: 0o755 });
  const entry = { name: 'service-alpha-listen', service: true, modDir: config.root, command: ['worker', '--go'] };
  const { service } = renderUnits(config, entry, { env: { PATH: `${first}:${second}` }, nodeCommand: ['/node'] });
  assert.match(service, new RegExp(`^ExecStart=${second}/worker --go$`, 'm'));
});

test('unknown service executable aborts systemd install before writing units', () => {
  const { config, unitDir } = setup();
  const systemctl = fakeSystemctl();
  const services = [{ name: 'alpha-listen', modDir: config.root, command: ['absent-worker'] }];
  assert.throws(() => manageUnits({ ...config, services }, { unitDir, systemctl, env: { PATH: tmpDir() }, nodeCommand: ['/node'] }),
    /service 'alpha-listen': executable 'absent-worker' not found in PATH/);
  assert.deepEqual(fs.readdirSync(unitDir), []);
  assert.deepEqual(systemctl.calls, []);
});

test('absolute service executable stays unchanged in a unit', () => {
  const { config } = setup();
  const entry = { name: 'service-alpha-listen', service: true, modDir: config.root, command: ['/opt/worker', '--go'] };
  assert.match(renderUnits(config, entry, { env: { PATH: '/missing' }, nodeCommand: ['/node'] }).service,
    /^ExecStart=\/opt\/worker --go$/m);
});

test('mod service install enables and restarts, then removes stale service and uninstalls', () => {
  const f = setup();
  const modDir = path.join(f.root, '.crewboss/mods/alpha');
  const config = { ...f.config, services: [{ name: 'alpha-listen', modDir, command: ['node', path.join(modDir, 'listen.mjs')] }] };
  const systemctl = fakeSystemctl();
  const installed = manageUnits(config, { unitDir: f.unitDir, systemctl, ...PATHS });
  assert.deepEqual(installed.installed, ['audit', 'tick', 'service-alpha-listen']);
  assert.equal(fs.existsSync(path.join(f.unitDir, 'crewboss-service-alpha-listen.timer')), false);
  assert.ok(systemctl.calls.some(([call]) => call === '--user enable --now crewboss-service-alpha-listen.service'));
  assert.ok(systemctl.calls.some(([call]) => call === '--user restart crewboss-service-alpha-listen.service'));
  const removed = fakeSystemctl();
  assert.deepEqual(manageUnits({ ...config, services: [] }, { unitDir: f.unitDir, systemctl: removed, ...PATHS }).removed, ['service-alpha-listen']);
  assert.ok(removed.calls.some(([call]) => call === '--user disable --now crewboss-service-alpha-listen.service'));
  manageUnits(config, { unitDir: f.unitDir, systemctl: fakeSystemctl(), ...PATHS });
  const uninstall = fakeSystemctl();
  assert.ok(manageUnits(config, { uninstall: true, unitDir: f.unitDir, systemctl: uninstall, ...PATHS }).removed.includes('service-alpha-listen'));
  assert.ok(uninstall.calls.some(([call]) => call === '--user disable --now crewboss-service-alpha-listen.service'));
});

test('units quote paths with spaces and escape % specifiers', () => {
  const { config } = setup();
  const { service } = renderUnits({ ...config, path: '/my ws/crewboss.json' }, config.routines[0], {
    env: { PATH: '/a b:/c%d', HOME: '/h' }, nodeCommand: ['/usr/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js',
  });
  assert.match(service, /^Environment="PATH=\/a b:\/c%%d"$/m);
  assert.match(service, /--config "\/my ws\/crewboss.json" routines run audit$/m);
});

test('without a nodeCommand the unit uses a stable node, never a versioned path', () => {
  const { config } = setup();
  const { service } = renderUnits(config, config.routines[0], { env: { PATH: '/nonexistent-dir', HOME: '/h' }, binPath: '/opt/crewboss/bin/crewboss.js' });
  assert.match(service, /^ExecStart=\/usr\/bin\/env node \/opt\/crewboss\/bin\/crewboss\.js --config /m);
});

test('the unit prefix comes from unit_prefix', () => {
  const { config } = setup([ROUTINE], { unit_prefix: 'work-' });
  const { unit, timer } = renderUnits(config, config.routines[0], PATHS);
  assert.equal(unit, 'work-audit');
  assert.match(timer, /^Unit=work-audit\.service$/m);
});

test('install writes units for enabled routines, removes stale ones and enables timers', () => {
  const disabled = { ...ROUTINE, name: 'paused', enabled: false };
  const { config, unitDir } = setup([ROUTINE, disabled]);
  for (const file of ['crewboss-paused.service', 'crewboss-paused.timer', 'crewboss-gone.timer', 'other-unit.timer']) {
    fs.writeFileSync(path.join(unitDir, file), 'old');
  }
  const systemctl = fakeSystemctl();
  const result = manageUnits(config, { unitDir, systemctl, ...PATHS });

  assert.deepEqual(result, { installed: ['audit', 'tick'], removed: ['gone', 'paused'] });
  assert.deepEqual(fs.readdirSync(unitDir).sort(), ['crewboss-audit.service', 'crewboss-audit.timer', 'crewboss-tick.service', 'crewboss-tick.timer', 'other-unit.timer']);
  assert.match(fs.readFileSync(path.join(unitDir, 'crewboss-audit.timer'), 'utf8'), /OnCalendar=hourly/);
  assert.deepEqual(systemctl.calls, [
    ['--user disable --now crewboss-gone.timer', false],
    ['--user disable --now crewboss-paused.timer', false],
    ['--user daemon-reload', true],
    ['--user enable --now crewboss-audit.timer', true],
    ['--user enable --now crewboss-tick.timer', true],
  ]);
  assert.ok(fs.existsSync(path.join(config.logsDir, 'routines')));
});

test('uninstall removes every unit with the prefix', () => {
  const { config, unitDir } = setup();
  const systemctl = fakeSystemctl();
  manageUnits(config, { unitDir, systemctl, ...PATHS });
  const uninstall = fakeSystemctl();
  const result = manageUnits(config, { uninstall: true, unitDir, systemctl: uninstall, ...PATHS });
  assert.deepEqual(result, { installed: [], removed: ['audit', 'tick'] });
  assert.deepEqual(fs.readdirSync(unitDir), []);
  assert.deepEqual(uninstall.calls, [
    ['--user disable --now crewboss-audit.timer', false],
    ['--user disable --now crewboss-tick.timer', false],
    ['--user daemon-reload', true],
  ]);
});

test('a failing systemctl check propagates', () => {
  const { config, unitDir } = setup();
  const systemctl = (args, { check }) => {
    if (check) throw new Error(`systemctl ${args.join(' ')} failed: exit 1`);
    return 1;
  };
  assert.throws(() => manageUnits(config, { unitDir, systemctl, ...PATHS }), /daemon-reload failed/);
});
