import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { manageLaunchd, nextRunAt, onCalendarToLaunchd, renderPlist } from '../src/launchd.js';
import { schedulerFor } from '../src/schedule.js';
import { ROUTINE, makeRoutineWorkspace, sink, tmpDir } from './helpers.js';

const PATHS = { env: { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/test' }, nodeCommand: ['/opt/homebrew/bin/node'], binPath: '/opt/crewboss/bin/crewboss.js' };

test('without a nodeCommand the plist uses a stable node, never a versioned path', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const plist = renderPlist(config, config.routines[0], { env: { PATH: '/nonexistent-dir', HOME: '/h' }, binPath: '/opt/crewboss/bin/crewboss.js' });
  assert.match(plist, /<array>\n    <string>\/usr\/bin\/env<\/string>\n    <string>node<\/string>\n    <string>\/opt\/crewboss\/bin\/crewboss\.js<\/string>/);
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

test('the plist runs crewboss routines run with the config, PATH, HOME, logs and calendar', () => {
  const ws = makeRoutineWorkspace([{ ...ROUTINE, schedule: 'Mon..Tue 09:00' }]);
  const config = loadConfig(ws.configPath);
  const plist = renderPlist(config, config.routines[0], PATHS);
  const log = path.join(ws.root, 'logs/crewboss/routines/audit.log');
  assert.match(plist, /<key>Label<\/key><string>crewboss-audit<\/string>/);
  assert.ok(plist.includes([
    '    <string>/opt/homebrew/bin/node</string>',
    '    <string>/opt/crewboss/bin/crewboss.js</string>',
    '    <string>--config</string>',
    `    <string>${ws.configPath}</string>`,
    '    <string>routines</string>',
    '    <string>run</string>',
    '    <string>audit</string>',
  ].join('\n')));
  assert.ok(plist.includes(`<key>WorkingDirectory</key><string>${ws.root}</string>`));
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin<\/string>/);
  assert.match(plist, /<key>HOME<\/key><string>\/Users\/test<\/string>/);
  assert.ok(plist.includes(`<key>StandardOutPath</key><string>${log}</string>`));
  assert.ok(plist.includes(`<key>StandardErrorPath</key><string>${log}</string>`));
  assert.equal(plist.match(/<key>Weekday<\/key>/g).length, 2);
  assert.match(plist, /<key>RunAtLoad<\/key><false\/>/);
});

test('mod service plist keeps the process alive and starts at load', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');
  const service = { name: 'service-alpha-listen', service: true, modDir, command: ['node', path.join(modDir, 'listen.mjs')] };
  const plist = renderPlist(config, service, PATHS);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.doesNotMatch(plist, /StartCalendarInterval|StartInterval/);
  assert.ok(plist.includes(`<key>CREWBOSS_CONFIG</key><string>${config.path}</string>`));
  assert.ok(plist.includes(`<key>CREWBOSS_MOD_DIR</key><string>${modDir}</string>`));
  assert.match(plist, /<key>Label<\/key><string>crewboss-service-alpha-listen<\/string>/);
  assert.match(plist, /<key>ProgramArguments<\/key>\n  <array>\n    <string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.ok(plist.includes(`<string>${path.join(modDir, 'listen.mjs')}</string>`));
  const agentsDir = tmpDir();
  const launchctl = fakeLaunchctl();
  assert.ok(manageLaunchd({ ...config, services: [{ ...service, name: 'alpha-listen' }] }, { agentsDir, launchctl, uid: 501, ...PATHS }).installed.includes('service-alpha-listen'));
  assert.ok(fs.existsSync(path.join(agentsDir, 'crewboss-service-alpha-listen.plist')));
  const removal = fakeLaunchctl();
  assert.ok(manageLaunchd(config, { agentsDir, launchctl: removal, uid: 501, ...PATHS }).removed.includes('service-alpha-listen'));
  assert.ok(removal.calls.some(([call]) => call === 'bootout gui/501/crewboss-service-alpha-listen'));
  manageLaunchd({ ...config, services: [{ ...service, name: 'alpha-listen' }] }, { agentsDir, launchctl: fakeLaunchctl(), uid: 501, ...PATHS });
  assert.ok(manageLaunchd(config, { uninstall: true, agentsDir, launchctl: fakeLaunchctl(), uid: 501, ...PATHS }).removed.includes('service-alpha-listen'));
});

test('service node uses stableNodeCommand fallback in a plist', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const service = { name: 'service-alpha-listen', service: true, modDir: ws.root, command: ['node', '/mod/listen.js'] };
  const plist = renderPlist(config, service, { env: { PATH: '/missing' } });
  assert.match(plist, /<key>ProgramArguments<\/key>\n  <array>\n    <string>\/usr\/bin\/env<\/string>\n    <string>node<\/string>\n    <string>\/mod\/listen\.js<\/string>/);
});

test('service bare executable uses the first executable on the stored PATH in a plist', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const first = tmpDir();
  const second = tmpDir();
  fs.writeFileSync(path.join(first, 'worker'), 'no');
  fs.writeFileSync(path.join(second, 'worker'), 'yes', { mode: 0o755 });
  const service = { name: 'service-alpha-listen', service: true, modDir: ws.root, command: ['worker', '--go'] };
  const plist = renderPlist(config, service, { env: { PATH: `${first}:${second}` }, nodeCommand: ['/node'] });
  assert.ok(plist.includes(`<key>ProgramArguments</key>\n  <array>\n    <string>${second}/worker</string>\n    <string>--go</string>`));
});

test('unknown service executable aborts launchd install before writing plists', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const agentsDir = path.join(tmpDir(), 'LaunchAgents');
  const launchctl = fakeLaunchctl();
  const services = [{ name: 'alpha-listen', modDir: ws.root, command: ['absent-worker'] }];
  assert.throws(() => manageLaunchd({ ...config, services }, { agentsDir, launchctl, uid: 501, env: { PATH: tmpDir() }, nodeCommand: ['/node'] }),
    /service 'alpha-listen': executable 'absent-worker' not found in PATH/);
  assert.equal(fs.existsSync(agentsDir), false);
  assert.deepEqual(launchctl.calls, []);
});

test('absolute service executable stays unchanged in a plist', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const service = { name: 'service-alpha-listen', service: true, modDir: ws.root, command: ['/opt/worker', '--go'] };
  const plist = renderPlist(config, service, { env: { PATH: '/missing' }, nodeCommand: ['/node'] });
  assert.match(plist, /<key>ProgramArguments<\/key>\n  <array>\n    <string>\/opt\/worker<\/string>\n    <string>--go<\/string>/);
});

test('plist values are XML-escaped', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const plist = renderPlist({ ...config, path: '/a & b/<crewboss>.json' }, config.routines[0], PATHS);
  assert.ok(plist.includes('<string>/a &amp; b/&lt;crewboss&gt;.json</string>'));
});

function fakeLaunchctl() {
  const calls = [];
  const launchctl = (args, { check }) => { calls.push([args.join(' '), check]); return 0; };
  launchctl.calls = calls;
  return launchctl;
}

test('install writes a plist per enabled routine, removes stale ones and bootstraps them', () => {
  const ws = makeRoutineWorkspace([ROUTINE, { ...ROUTINE, name: 'paused', enabled: false }]);
  const config = loadConfig(ws.configPath);
  const agentsDir = tmpDir();
  for (const file of ['crewboss-paused.plist', 'crewboss-gone.plist', 'com.other.plist']) fs.writeFileSync(path.join(agentsDir, file), 'old');
  const launchctl = fakeLaunchctl();
  const result = manageLaunchd(config, { agentsDir, launchctl, uid: 501, ...PATHS });
  assert.deepEqual(result, { installed: ['audit', 'tick'], removed: ['gone', 'paused'] });
  assert.deepEqual(fs.readdirSync(agentsDir).sort(), ['com.other.plist', 'crewboss-audit.plist', 'crewboss-tick.plist']);
  assert.match(fs.readFileSync(path.join(agentsDir, 'crewboss-audit.plist'), 'utf8'), /<key>Minute<\/key><integer>0<\/integer>/);
  assert.deepEqual(launchctl.calls, [
    ['bootout gui/501/crewboss-gone', false],
    ['bootout gui/501/crewboss-paused', false],
    ['bootout gui/501/crewboss-audit', false],
    [`bootstrap gui/501 ${path.join(agentsDir, 'crewboss-audit.plist')}`, true],
    ['bootout gui/501/crewboss-tick', false],
    [`bootstrap gui/501 ${path.join(agentsDir, 'crewboss-tick.plist')}`, true],
  ]);
});

test('uninstall removes every plist with the prefix', () => {
  const ws = makeRoutineWorkspace();
  const config = loadConfig(ws.configPath);
  const agentsDir = tmpDir();
  manageLaunchd(config, { agentsDir, launchctl: fakeLaunchctl(), uid: 501, ...PATHS });
  const launchctl = fakeLaunchctl();
  assert.deepEqual(manageLaunchd(config, { uninstall: true, agentsDir, launchctl, uid: 501, ...PATHS }), { installed: [], removed: ['audit', 'tick'] });
  assert.deepEqual(fs.readdirSync(agentsDir), []);
  assert.deepEqual(launchctl.calls, [['bootout gui/501/crewboss-audit', false], ['bootout gui/501/crewboss-tick', false]]);
});

test('an untranslatable schedule fails before anything is written', () => {
  const ws = makeRoutineWorkspace([ROUTINE, { ...ROUTINE, name: 'odd', schedule: '2026-12-24 10:00' }]);
  const config = loadConfig(ws.configPath);
  const agentsDir = path.join(tmpDir(), 'LaunchAgents');
  const launchctl = fakeLaunchctl();
  assert.throws(() => manageLaunchd(config, { agentsDir, launchctl, uid: 501, ...PATHS }), /schedule '2026-12-24 10:00' cannot be used with launchd/);
  assert.equal(fs.existsSync(agentsDir), false);
  assert.deepEqual(launchctl.calls, []);
});

test('the scheduler is systemd on Linux, launchd on macOS and unsupported elsewhere', () => {
  assert.equal(schedulerFor('linux'), 'systemd');
  assert.equal(schedulerFor('darwin'), 'launchd');
  assert.throws(() => schedulerFor('win32'), /not supported on win32/);
});

test('routines install on macOS goes through launchd from the CLI', async () => {
  const { root } = makeRoutineWorkspace();
  const agentsDir = tmpDir();
  const launchctl = fakeLaunchctl();
  const stdout = sink();
  const code = await main(['routines', 'install'], { cwd: root, env: {}, stdout, stderr: sink(), platform: 'darwin', agentsDir, launchctl, uid: 501 });
  assert.equal(code, 0);
  assert.match(stdout.text(), /installed crewboss-audit \(launchd\)/);
  assert.deepEqual(fs.readdirSync(agentsDir), ['crewboss-audit.plist', 'crewboss-tick.plist']);
  const stderr = sink();
  assert.equal(await main(['routines', 'install'], { cwd: root, env: {}, stdout: sink(), stderr, platform: 'win32' }), 1);
  assert.match(stderr.text(), /not supported on win32/);
});

test('nextRunAt gives the next local time launchd would start the routine', () => {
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
