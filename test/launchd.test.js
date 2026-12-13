import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { manageLaunchd, nextRunAt, onCalendarToLaunchd, renderPlist, runLaunchctl } from '../src/launchd.js';
import { schedulerFor } from '../src/schedule.js';
import { RECURRING_TASK, makeTaskWorkspace, sink, tmpDir } from './helpers.js';

const PATHS = { env: { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/test' }, nodeCommand: ['/opt/homebrew/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };
test('launchctl output is captured on success and included only in checked failures', () => {
  const calls = [];
  const spawn = (_command, _args, options) => { calls.push(options); return { status: 0, stdout: 'noisy output', stderr: 'unit paragraph' }; };
  assert.equal(runLaunchctl(['list'], { spawn }), 0);
  assert.deepEqual(calls[0].stdio, ['ignore', 'pipe', 'pipe']);
  assert.throws(() => runLaunchctl(['bootstrap'], { spawn: () => ({ status: 1, stdout: 'detail\n', stderr: 'failure\n' }) }), /exit 1: detail\nfailure$/);
  assert.throws(() => runLaunchctl(['bootstrap'], { spawn: () => ({ status: 1, stdout: '', stderr: '' }) }), /exit 1$/);
});

test('without a nodeCommand the plist uses a stable node', () => {
  const ws = makeTaskWorkspace();
  const config = loadConfig(ws.configPath);
  const plist = renderPlist(config, { env: { PATH: '/nonexistent-dir', HOME: '/h' }, binPath: '/opt/crewboss/bin/crewboss.js' });
  assert.match(plist, /<string>\/usr\/bin\/env<\/string>\n    <string>node<\/string>/);
});

test('OnCalendar shorthands become launchd calendar intervals', () => {
  assert.deepEqual(onCalendarToLaunchd('hourly'), [{ Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('daily'), [{ Hour: 0, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('Weekly'), [{ Weekday: 1, Hour: 0, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('monthly'), [{ Day: 1, Hour: 0, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('yearly'), [{ Month: 1, Day: 1, Hour: 0, Minute: 0 }]);
});

test('weekdays, dates, times, lists, ranges and steps are translated', () => {
  assert.deepEqual(onCalendarToLaunchd('Mon *-*-* 09:00:00'), [{ Weekday: 1, Hour: 9, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('Sat,Sun 10:30'), [{ Weekday: 0, Hour: 10, Minute: 30 }, { Weekday: 6, Hour: 10, Minute: 30 }]);
  assert.deepEqual(onCalendarToLaunchd('Mon..Fri 08:30').map((e) => e.Weekday), [1, 2, 3, 4, 5]);
  assert.deepEqual(onCalendarToLaunchd('*-*-* 00/4:00:00').map((e) => e.Hour), [0, 4, 8, 12, 16, 20]);
  assert.deepEqual(onCalendarToLaunchd('*-*-* 9,17:15'), [{ Hour: 9, Minute: 15 }, { Hour: 17, Minute: 15 }]);
  assert.deepEqual(onCalendarToLaunchd('*-*-01 06:00'), [{ Day: 1, Hour: 6, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('*-01,07-15 03:00'), [{ Month: 1, Day: 15, Hour: 3, Minute: 0 }, { Month: 7, Day: 15, Hour: 3, Minute: 0 }]);
  assert.deepEqual(onCalendarToLaunchd('*-*-* *:00/15:00').map((e) => e.Minute), [0, 15, 30, 45]);
  assert.deepEqual(onCalendarToLaunchd('Tue'), [{ Weekday: 2, Hour: 0, Minute: 0 }]);
});

test('schedules launchd cannot express are refused with a hint', () => {
  for (const [schedule, reason] of [
    ['2026-12-24 10:00', /specific year/],
    ['*-*-* 10:00:30', /seconds/],
    ['*-*-* *:*:00', /every minute/],
    ['Mon *-*-01 10:00', /weekdays with specific days/],
    ['Funday 10:00', /invalid weekday/],
    ['*-*-* 25:00', /hour 25 is out of range/],
    ['*-*-* 10:00 extra', /unexpected 'extra'/],
    ['minutely', /invalid weekday/],
  ]) {
    assert.throws(() => onCalendarToLaunchd(schedule), (err) => reason.test(err.message) && /use forms like/.test(err.message), schedule);
  }
});

test('serve LaunchAgent keeps running with config, PATH, HOME, and logs', () => {
  const ws = makeTaskWorkspace();
  const plist = renderPlist(loadConfig(ws.configPath), PATHS);
  assert.match(plist, /<key>Label<\/key><string>crewboss-serve<\/string>/);
  assert.match(plist, /<string>serve<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.ok(plist.includes(`<key>CREWBOSS_CONFIG</key><string>${ws.configPath}</string>`));
  assert.ok(plist.includes(`<key>StandardOutPath</key><string>${path.join(ws.root, 'logs/crewboss/serve.log')}</string>`));
});
function fakeLaunchctl() {
  const calls = [];
  const launchctl = (args, { check }) => { calls.push([args.join(' '), check]); return 0; };
  launchctl.calls = calls;
  return launchctl;
}
test('install reconciles all prefixed LaunchAgents into one serve agent', () => {
  const ws = makeTaskWorkspace([], { tidy: { stale_after_days: 14 } });
  const config = loadConfig(ws.configPath);
  const agentsDir = tmpDir();
  for (const file of ['crewboss-tick.plist', 'crewboss-tidy.plist', 'crewboss-service-a.plist', 'other.plist'])
    fs.writeFileSync(path.join(agentsDir, file), 'old');
  const launchctl = fakeLaunchctl();
  assert.deepEqual(manageLaunchd(config, { agentsDir, launchctl, uid: 501, ...PATHS }),
    { installed: ['serve'], removed: ['service-a', 'tick', 'tidy'] });
  assert.deepEqual(fs.readdirSync(agentsDir).sort(), ['crewboss-serve.plist', 'other.plist']);
  assert.ok(launchctl.calls.some(([cmd]) => cmd === `bootstrap gui/501 ${path.join(agentsDir, 'crewboss-serve.plist')}`));
});
test('uninstall removes the serve LaunchAgent', () => {
  const ws = makeTaskWorkspace();
  const config = loadConfig(ws.configPath);
  const agentsDir = tmpDir();
  manageLaunchd(config, { agentsDir, launchctl: fakeLaunchctl(), uid: 501, ...PATHS });
  assert.deepEqual(manageLaunchd(config, { uninstall: true, agentsDir, launchctl: fakeLaunchctl(), uid: 501, ...PATHS }),
    { installed: [], removed: ['serve'] });
  assert.deepEqual(fs.readdirSync(agentsDir), []);
});
test('the supervisor is systemd on Linux, launchd on macOS, and manual elsewhere', () => {
  assert.equal(schedulerFor('linux'), 'systemd');
  assert.equal(schedulerFor('darwin'), 'launchd');
  assert.throws(() => schedulerFor('win32'), /crewboss serve/);
});
test('crewboss install on macOS uses the single LaunchAgent', async () => {
  const { root } = makeTaskWorkspace();
  const agentsDir = tmpDir();
  const stdout = sink();
  const code = await main(['install'], { cwd: root, env: {}, stdout, stderr: sink(),
    platform: 'darwin', agentsDir, launchctl: fakeLaunchctl(), uid: 501 });
  assert.equal(code, 0);
  assert.match(stdout.text(), /installed crewboss-serve \(launchd\)/);
  assert.deepEqual(fs.readdirSync(agentsDir), ['crewboss-serve.plist']);
});

test('nextRunAt gives the next local time for OnCalendar schedules', () => {
  const from = new Date(2026, 10, 23, 14, 5); // Monday
  assert.deepEqual(nextRunAt('Mon..Fri 08:00', from), new Date(2026, 10, 24, 8, 0));
  assert.deepEqual(nextRunAt('hourly', from), new Date(2026, 10, 23, 15, 0));
  assert.deepEqual(nextRunAt('*-*-01 06:00', from), new Date(2026, 11, 1, 6, 0));
  assert.deepEqual(nextRunAt('*-*-* 00/4:00:00', from), new Date(2026, 10, 23, 16, 0));
  assert.deepEqual(nextRunAt('Sat,Sun 10:30', from), new Date(2026, 10, 28, 10, 30));
  assert.deepEqual(nextRunAt('Mon 14:05', from), new Date(2026, 10, 30, 14, 5));
  assert.equal(nextRunAt('*-02-30 00:00', from), null);
  assert.throws(() => nextRunAt('every minute', from));
});
