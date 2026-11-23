/**
 * Presence of the main Claude Code sessions (the "CEOs" of the 3D office). Claude Code hooks call
 * `foreman presence busy|idle|gone` (UserPromptSubmit, Stop, SessionEnd); the office draws one CEO
 * per live presence and the runs launched with `--notify <session>` are the agents it directs.
 *
 * A hook must never break the session it hangs from, so `foreman presence` is silent, fast and
 * always exits 0: its errors only go to a log file. foreman's own agents are Claude sessions too,
 * but they are not CEOs: with FOREMAN_RUN_ID in the environment the command does nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findConfig, loadConfig } from './config.js';
import { RUN_ID_ENV } from './events.js';
import { isoNow } from './rundir.js';
import { openStore, PRESENCE_STATES } from './store.js';

export const PRESENCE_ACTIONS = [...PRESENCE_STATES, 'gone'];
/** A presence nobody updated for this long is gone (a busy session may think for a long time). */
export const IDLE_TTL_MS = 15 * 60 * 1000;
export const BUSY_TTL_MS = 60 * 60 * 1000;
export const LOG_NAME = 'presence.log';
const STDIN_TIMEOUT_MS = 1000;
const SESSION_RE = /^[^\s\u0000-\u001f]{1,100}$/;

/** Milliseconds since `updated_at` (Infinity if the row has no valid date). */
function ageOf(row, now) {
  const time = Date.parse(row?.updated_at);
  return Number.isNaN(time) ? Infinity : now - time;
}

/** True while a presence row is still valid: updated within its TTL (15 min idle, 60 min busy). */
export function isPresent(row, now = Date.now()) {
  return ageOf(row, now) <= (row.state === 'busy' ? BUSY_TTL_MS : IDLE_TTL_MS);
}

/** The rows of `store` that are still present, oldest start first. */
export function livePresence(store, now = Date.now()) {
  return store.listPresence().filter((row) => isPresent(row, now));
}

/**
 * The name of a session when `--session` is not given: `claude-` plus the first 8 characters of the
 * `session_id` that Claude Code sends to hooks on stdin (for example `claude-3f2a9c1d`). The main
 * session can pass a friendlier name with `--session` (the one `ListAgents` shows, e.g. `workspace-fd`),
 * which is also the one to give `foreman agent --notify`.
 */
export function sessionFromHook(input) {
  const id = typeof input?.session_id === 'string' ? input.session_id.replace(/[^A-Za-z0-9_-]/g, '') : '';
  return id ? `claude-${id.slice(0, 8)}` : null;
}

/** The JSON object Claude Code sends to a hook on stdin; {} if the text is empty or not an object. */
export function parseHookInput(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** What stdin holds, read for at most `timeoutMs`; '' for a terminal or an unreadable stream. */
export function readStdin(stream, timeoutMs = STDIN_TIMEOUT_MS) {
  if (!stream || stream.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks = [];
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      stream.off?.('data', onData);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => chunks.push(Buffer.from(chunk));
    timer = setTimeout(done, timeoutMs);
    stream.on('data', onData);
    stream.once('end', done);
    stream.once('error', done);
  });
}

/** Append a line to the presence log; never throws. */
export function logPresenceError(file, message) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${isoNow()} ${String(message).replace(/\s*\n\s*/g, ' ')}\n`);
  } catch {
    // nothing else can be done: a hook stays silent
  }
}

/**
 * Run `foreman presence <action>`. Resolves with 0 always, writing nothing to stdout or stderr.
 * `args`: {action, session?, cwd?}. Stdin is read (for the hook JSON) only without `--session`.
 */
export async function runPresenceCommand(args, {
  configPath = null, env = process.env, cwd = process.cwd(), stdin = process.stdin, store = undefined, now = Date.now,
} = {}) {
  if (env[RUN_ID_ENV]) return 0;
  let logFile = path.join(os.tmpdir(), LOG_NAME);
  let db = store;
  try {
    const config = loadConfig(findConfig({ cliPath: configPath, env, cwd }));
    logFile = path.join(config.logsDir, LOG_NAME);
    let session = args.session ?? null;
    let dir = args.cwd ?? null;
    if (!session) {
      const input = parseHookInput(await readStdin(stdin));
      session ??= sessionFromHook(input);
      dir ??= typeof input.cwd === 'string' ? input.cwd : null;
    }
    if (!session) throw new Error('no session: pass --session <name> or pipe the hook JSON (with session_id) to stdin');
    if (!SESSION_RE.test(session)) throw new Error(`invalid session name '${session}'`);
    db ??= openStore(config.root);
    if (args.action === 'gone') {
      db.removePresence(session);
    } else {
      db.setPresence(session, { state: args.action, cwd: dir ?? cwd, expired: (row) => !isPresent(row, now()) });
    }
  } catch (err) {
    logPresenceError(logFile, `presence ${args.action}: ${err.message}`);
  } finally {
    if (!store) db?.close();
  }
  return 0;
}
