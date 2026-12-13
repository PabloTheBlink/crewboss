import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { manageUnits, renderUnits, runSystemctl } from '../src/units.js';
import { makeTaskWorkspace, tmpDir } from './helpers.js';

const PATHS = { env: { PATH: '/tools/bin', HOME: '/home/test' }, nodeCommand: ['/usr/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };
test('systemctl output is captured on success and included only in checked failures', () => {
  const calls = [];
  const spawn = (_command, _args, options) => { calls.push(options); return { status: 0, stdout: 'noisy output', stderr: 'unit paragraph' }; };
  assert.equal(runSystemctl(['--user', 'daemon-reload'], { spawn }), 0);
  assert.deepEqual(calls[0].stdio, ['ignore', 'pipe', 'pipe']);
  assert.throws(() => runSystemctl(['--user', 'enable'], { spawn: () => ({ status: 1, stdout: 'detail\n', stderr: 'failure\n' }) }), /exit 1: detail\nfailure$/);
  assert.throws(() => runSystemctl(['--user', 'enable'], { spawn: () => ({ status: 1, stdout: '', stderr: '' }) }), /exit 1$/);
});
function setup(configData = {}) {
  const ws = makeTaskWorkspace([], configData);
  return { ...ws, config: loadConfig(ws.configPath), unitDir: tmpDir() };
}
function fakeSystemctl() {
  const calls = [];
  const systemctl = (args, opts) => { calls.push([args.join(' '), opts.check]); return 0; };
  systemctl.calls = calls;
  return systemctl;
}
test('renders the single serve service with restart policy, environment, and detached-round survival', () => {
  const { root, configPath, config } = setup();
  const { unit, service } = renderUnits(config, PATHS);
  assert.equal(unit, 'crewboss-serve');
  for (const line of ['Type=simple', 'Restart=always', 'RestartSec=10', 'KillMode=process',
    'WantedBy=default.target', `WorkingDirectory=${root}`, `Environment=CREWBOSS_CONFIG=${configPath}`,
    `ExecStart=/usr/bin/node /opt/crewboss/bin/crewboss.js --config ${configPath} serve`,
    `StandardOutput=append:${path.join(config.logsDir, 'serve.log')}`]) assert.ok(service.includes(line));
});
test('unit escapes paths and uses stable node', () => {
  const { config } = setup({ unit_prefix: 'work-' });
  const { unit, service } = renderUnits({ ...config, path: '/my ws/crewboss.json' },
    { env: { PATH: '/a b:/c%d', HOME: '/h' }, binPath: PATHS.binPath });
  assert.equal(unit, 'work-serve');
  assert.match(service, /^Environment="PATH=\/a b:\/c%%d"$/m);
  assert.match(service, /--config "\/my ws\/crewboss.json" serve$/m);
  assert.match(service, /^ExecStart=\/usr\/bin\/env node /m);
});
test('install reconciles all prefixed systemd units into one serve service and restarts it', () => {
  const { config, unitDir } = setup({ tidy: { stale_after_days: 14 } });
  for (const file of ['crewboss-tick.service', 'crewboss-tick.timer', 'crewboss-tidy.service',
    'crewboss-service-a.service', 'other.service']) fs.writeFileSync(path.join(unitDir, file), 'old');
  const systemctl = fakeSystemctl();
  assert.deepEqual(manageUnits(config, { unitDir, systemctl, ...PATHS }),
    { installed: ['serve'], removed: ['service-a', 'tick', 'tidy'] });
  assert.deepEqual(fs.readdirSync(unitDir).sort(), ['crewboss-serve.service', 'other.service']);
  assert.ok(systemctl.calls.some(([cmd]) => cmd === '--user enable --now crewboss-serve.service'));
  assert.ok(systemctl.calls.some(([cmd]) => cmd === '--user restart crewboss-serve.service'));
});
test('uninstall removes every prefixed systemd unit', () => {
  const { config, unitDir } = setup();
  manageUnits(config, { unitDir, systemctl: fakeSystemctl(), ...PATHS });
  const systemctl = fakeSystemctl();
  assert.deepEqual(manageUnits(config, { uninstall: true, unitDir, systemctl, ...PATHS }),
    { installed: [], removed: ['serve'] });
  assert.deepEqual(fs.readdirSync(unitDir), []);
  assert.ok(systemctl.calls.some(([cmd]) => cmd === '--user disable --now crewboss-serve.service'));
});
