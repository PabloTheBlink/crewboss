/**
 * macOS LaunchAgent for serve, plus OnCalendar parsing for recurring tasks.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { stableNodeCommand } from './node-command.js';
import { BIN_PATH, unitName } from './units.js';

const MAX_INTERVALS = 300;
const SHORTHANDS = {
  hourly: [{ Minute: 0 }],
  daily: [{ Hour: 0, Minute: 0 }],
  weekly: [{ Weekday: 1, Hour: 0, Minute: 0 }],
  monthly: [{ Day: 1, Hour: 0, Minute: 0 }],
  yearly: [{ Month: 1, Day: 1, Hour: 0, Minute: 0 }],
  annually: [{ Month: 1, Day: 1, Hour: 0, Minute: 0 }],
};
const WEEKDAYS = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
const WEEKDAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HINT = "use forms like 'hourly', 'daily', 'Mon *-*-* 09:00:00', 'Mon..Fri 08:30', '*-*-* 00/4:00:00' or '*-*-01 06:00'";

export function defaultLaunchAgentsDir() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents');
}

function fail(schedule, reason) {
  throw new Error(`schedule '${schedule}' cannot be used with launchd: ${reason}; ${HINT}`);
}

/** Parse one numeric calendar field (`*`, `5`, `1,15`, `1..5`, `0/4`). null means any value. */
function parseField(text, min, max, schedule, name) {
  if (text === '*') return null;
  const values = new Set();
  for (const item of text.split(',')) {
    let match;
    if ((match = /^(\*|\d+)\/(\d+)$/.exec(item))) {
      const start = match[1] === '*' ? min : Number(match[1]);
      const step = Number(match[2]);
      if (step < 1) fail(schedule, `invalid step in ${name}`);
      for (let v = start; v <= max; v += step) values.add(v);
    } else if ((match = /^(\d+)\.\.(\d+)$/.exec(item))) {
      for (let v = Number(match[1]); v <= Number(match[2]); v += 1) values.add(v);
    } else if (/^\d+$/.test(item)) {
      values.add(Number(item));
    } else {
      fail(schedule, `invalid ${name} '${item}'`);
    }
  }
  for (const v of values) if (v < min || v > max) fail(schedule, `${name} ${v} is out of range`);
  return [...values].sort((a, b) => a - b);
}

function parseWeekdays(text, schedule) {
  const values = new Set();
  for (const item of text.toLowerCase().split(',')) {
    const [from, to, extra] = item.split('..').map((d) => d.slice(0, 3));
    if (extra !== undefined || !(from in WEEKDAYS) || (to !== undefined && !(to in WEEKDAYS))) {
      fail(schedule, `invalid weekday '${item}'`);
    }
    if (to === undefined) {
      values.add(WEEKDAYS[from]);
      continue;
    }
    const a = WEEKDAY_ORDER.indexOf(from);
    const b = WEEKDAY_ORDER.indexOf(to);
    if (b < a) fail(schedule, `invalid weekday range '${item}'`);
    for (let i = a; i <= b; i += 1) values.add(WEEKDAYS[WEEKDAY_ORDER[i]]);
  }
  return [...values].sort((x, y) => x - y);
}

/**
 * Translate a systemd OnCalendar expression into launchd StartCalendarInterval entries.
 * Supports the shorthands (hourly, daily, weekly, monthly, yearly) and
 * `[weekdays] [*-month-day] [hour:minute[:00]]` with `*`, lists, ranges and steps.
 */
export function onCalendarToLaunchd(schedule) {
  const text = schedule.trim();
  const shorthand = SHORTHANDS[text.toLowerCase()];
  if (shorthand) return shorthand.map((entry) => ({ ...entry }));

  const tokens = text.split(/\s+/);
  let weekdays = null;
  let date = null;
  let time = null;
  if (/^[A-Za-z]/.test(tokens[0])) weekdays = parseWeekdays(tokens.shift(), schedule);
  for (const token of tokens) {
    if (time === null && token.includes(':') && !token.includes('-')) time = token;
    else if (date === null && token.includes('-') && !token.includes(':')) date = token;
    else fail(schedule, `unexpected '${token}'`);
  }

  const dateParts = (date ?? '*-*-*').split('-');
  if (dateParts.length === 3) {
    if (dateParts[0] !== '*') fail(schedule, 'a specific year is not supported');
    dateParts.shift();
  }
  if (dateParts.length !== 2) fail(schedule, `invalid date '${date}'`);
  const months = parseField(dateParts[0], 1, 12, schedule, 'month');
  const days = parseField(dateParts[1], 1, 31, schedule, 'day');

  const timeParts = (time ?? '00:00:00').split(':');
  if (timeParts.length < 2 || timeParts.length > 3) fail(schedule, `invalid time '${time}'`);
  if (timeParts.length === 3 && !/^0+$/.test(timeParts[2])) fail(schedule, 'seconds other than 00 are not supported');
  const hours = parseField(timeParts[0], 0, 23, schedule, 'hour');
  const minutes = parseField(timeParts[1], 0, 59, schedule, 'minute');

  if (weekdays && days) fail(schedule, 'combining weekdays with specific days is not supported');
  if (!minutes) fail(schedule, 'running every minute is not supported');

  let entries = [{}];
  for (const [key, values] of [['Month', months], ['Day', days], ['Weekday', weekdays], ['Hour', hours], ['Minute', minutes]]) {
    if (!values) continue;
    entries = entries.flatMap((entry) => values.map((v) => ({ ...entry, [key]: v })));
    if (entries.length > MAX_INTERVALS) fail(schedule, `it expands to more than ${MAX_INTERVALS} intervals`);
  }
  return entries;
}

/**
 * The next local time (a Date, after `from` and at least one minute later) when launchd would start
 * a routine with this schedule, or null if none within a year. Throws like onCalendarToLaunchd.
 */
export function nextRunAt(schedule, from = new Date()) {
  const entries = onCalendarToLaunchd(schedule);
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  for (let offset = 0; offset <= 366; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    let best = null;
    for (const entry of entries) {
      if (entry.Month !== undefined && entry.Month !== day.getMonth() + 1) continue;
      if (entry.Day !== undefined && entry.Day !== day.getDate()) continue;
      if (entry.Weekday !== undefined && entry.Weekday !== day.getDay()) continue;
      const hours = entry.Hour === undefined ? [...Array(24).keys()] : [entry.Hour];
      for (const hour of hours) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, entry.Minute ?? 0);
        if (at >= start && (best === null || at < best)) best = at;
      }
    }
    if (best) return best;
  }
  return null;
}

const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The single always-on serve LaunchAgent. */
export function renderPlist(config, { env = process.env, nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const label = unitName(config, 'serve');
  const log = path.join(config.logsDir, 'serve.log');
  const args = [...nodeCommand, binPath, '--config', config.path, 'serve'];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', '<dict>',
    `  <key>Label</key><string>${xml(label)}</string>`,
    '  <key>ProgramArguments</key>', '  <array>',
    ...args.map((arg) => `    <string>${xml(arg)}</string>`), '  </array>',
    `  <key>WorkingDirectory</key><string>${xml(config.root)}</string>`,
    '  <key>EnvironmentVariables</key>', '  <dict>',
    `    <key>PATH</key><string>${xml(env.PATH ?? '')}</string>`,
    `    <key>HOME</key><string>${xml(env.HOME ?? os.homedir())}</string>`,
    `    <key>CREWBOSS_CONFIG</key><string>${xml(config.path)}</string>`,
    '  </dict>',
    `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
    '  <key>KeepAlive</key><true/>', '  <key>RunAtLoad</key><true/>',
    '</dict>', '</plist>', '',
  ].join('\n');
}

/** Run `launchctl args`; with check, a failure throws. */
export function runLaunchctl(args, { check = true, spawn = spawnSync } = {}) {
  const result = spawn('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (check && (result.error || result.status !== 0)) {
    const detail = [result.stdout, result.stderr].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n');
    const reason = result.error ? result.error.message : detail ? `exit ${result.status}: ${detail}` : `exit ${result.status}`;
    throw new Error(`launchctl ${args.join(' ')} failed: ${reason}`);
  }
  return result.status;
}

/** Reconcile the single serve LaunchAgent and all units with this prefix. */
export function manageLaunchd(config, { uninstall = false, agentsDir = defaultLaunchAgentsDir(),
  launchctl = runLaunchctl, uid = process.getuid?.() ?? 0, env = process.env,
  nodeCommand = stableNodeCommand({ env }), binPath = BIN_PATH } = {}) {
  const prefix = config.unitPrefix;
  const domain = `gui/${uid}`;
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(config.logsDir, { recursive: true });
  const existing = fs.readdirSync(agentsDir).filter((file) => file.startsWith(prefix) && file.endsWith('.plist'))
    .map((file) => file.slice(prefix.length, -'.plist'.length));
  const removed = existing.filter((name) => uninstall || name !== 'serve').sort();
  for (const name of removed) {
    launchctl(['bootout', `${domain}/${prefix}${name}`], { check: false });
    fs.rmSync(path.join(agentsDir, `${prefix}${name}.plist`), { force: true });
  }
  if (!uninstall) {
    const label = unitName(config, 'serve');
    const file = path.join(agentsDir, `${label}.plist`);
    fs.writeFileSync(file, renderPlist(config, { env, nodeCommand, binPath }));
    launchctl(['bootout', `${domain}/${label}`], { check: false });
    launchctl(['bootstrap', domain, file], { check: true });
  }
  return { installed: uninstall ? [] : ['serve'], removed };
}
