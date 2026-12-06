/**
 * `crewboss serve`: a JSON API (under /api) with optional static UI hosting.
 *
 * Security, even on localhost (other sites in the browser can reach it):
 * - API requests need a token when exposed beyond loopback; loopback token auth is optional;
 * - the Host header must be exactly the configured host and port (DNS rebinding);
 * - a foreign Origin is refused, and writes must send JSON with its Content-Type;
 * - strict security headers (CSP 'self', no framing, no sniffing, no referrer).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { loadConfig, validateUi } from './config.js';
import {
  dotView, DUTY_STATUSES, dutyView, resolveDot, sayToDuty, spawnDutyRun, validateDot, validateDotPersona,
  validateDotUpdate, validateDuty, validateDutyMessageAfter, validateDutyPersona, validateDutyUpdate, validateWakeReason,
  validateDutyRunsOptions,
} from './duties.js';
import { isDue } from './due.js';
import { eventView, sayToRun } from './events.js';
import { TrackerError, UnsupportedError } from './errors.js';
import { nextRunAt } from './launchd.js';
import { isLockHeld } from './lock.js';
import { isValidScope } from './memory.js';
import { describeConfiguredPersonas } from './personas.js';
import { livePresence, presenceLabel } from './presence.js';
import { EVENT_DIRECTIONS, openStore, TASK_PRIORITIES, TASK_STATUSES } from './store.js';
import { makeTracker } from './trackers/index.js';
import { BIN_PATH } from './units.js';
import { filterDoneSince, parseDoneSince } from './task-time.js';
import { validateWatch } from './watches.js';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;
export const COOKIE_NAME = 'crewboss_token';
/** The session cookie lasts 30 days; a new token (restart without CREWBOSS_TOKEN) invalidates it anyway. */
export const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const STATIC_TYPES = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}));
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const MAX_BODY_BYTES = 1_000_000;
const MAX_LIMIT = 500;
const LIST_STATUSES = [...TASK_STATUSES, 'all'];
const TASK_FIELDS = ['title', 'notes', 'status', 'priority', 'assignee'];
/** Largest answer.md the API returns; longer answers are cut and flagged. */
export const MAX_ANSWER_BYTES = 200_000;
const TASK_SUMMARY_CHARS = 300;
const MAX_LOG_TAIL_BYTES = 20_000;
/** Longest message the API can send to an agent. */
const MAX_MESSAGE_CHARS = 10_000;
const RUN_EVENTS_SHOWN = 200;
const PRESENCE_EVENTS_SHOWN = 20;
const PRESENCE_RUNS_SCANNED = 500;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

/** The warning printed when the server listens beyond loopback, or null. */
export function exposureWarning(host) {
  if (isLoopback(host)) return null;
  return `warning: crewboss serve listens on ${host} and is reachable from the network; `
    + 'anyone with the token can read and change tasks and memory and run routines';
}

export function noTokenWarning() {
  return 'warning: crewboss serve is running without token authentication; anyone who can reach the URL can control agents, tasks and routines';
}

/** 0.0.0.0 and :: listen on every interface: no Host can be derived from them. */
export function isWildcard(host) {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

/**
 * Validate a public URL (the address people open): http or https origin, with no
 * path, query, fragment or credentials. Returns the URL object or throws Error.
 */
export function parsePublicUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid public URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`the public URL must be http or https: ${value}`);
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error(`the public URL must be an origin like https://crewboss.example.com, without path, query or credentials: ${value}`);
  }
  return url;
}

/**
 * The Host headers (lowercase) and origins the server accepts, and the origin to print.
 * With a public URL, only its host and origin. On loopback, the listening address plus
 * localhost (and 127.0.0.1 and [::1] when listening on "localhost"). Otherwise the
 * listening address only.
 */
export function allowedAddresses({ host, port, publicUrl = null }) {
  if (publicUrl) {
    const url = typeof publicUrl === 'string' ? parsePublicUrl(publicUrl) : publicUrl;
    return { hosts: [url.host.toLowerCase()], origins: [url.origin], origin: url.origin };
  }
  if (isWildcard(host)) {
    throw new Error(`listening on ${host} needs a public URL (the address people will open)`);
  }
  const own = `${hostLiteral(host)}:${port}`.toLowerCase();
  const hosts = [own];
  if (isLoopback(host)) {
    hosts.push(`localhost:${port}`);
    if (host === 'localhost') hosts.push(`127.0.0.1:${port}`, `[::1]:${port}`);
  }
  const unique = [...new Set(hosts)];
  return { hosts: unique, origins: unique.map((h) => `http://${h}`), origin: `http://${own}` };
}

export function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

const hostLiteral = (host) => (host.includes(':') ? `[${host}]` : host);

function sameSecret(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieValue(header, name) {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** The command that "run now" launches: the same crewboss, `routines run <name>`. */
export function routineRunCommand(config, name) {
  return [process.execPath, BIN_PATH, '--config', config.path, 'routines', 'run', name];
}

/** Start `routines run <name>` as a separate, detached process; the server does not wait for it. */
function spawnRoutineProcess(config, name) {
  const [command, ...args] = routineRunCommand(config, name);
  const child = nodeSpawn(command, args, { cwd: config.root, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return child.pid ?? null;
}

function spawnDutyProcess(config, id, dryRun = false) {
  return spawnDutyRun(config, id, { dryRun });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, status, value) {
  send(res, status, `${JSON.stringify(value)}\n`, { 'Content-Type': 'application/json; charset=utf-8' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(new HttpError(413, 'request body too large'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function readJson(req) {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'writes must send Content-Type: application/json');
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!isObject(value)) throw new Error('not an object');
    return value;
  } catch {
    throw new HttpError(400, 'the body must be a JSON object');
  }
}

function limitOf(query, fallback = 50) {
  const raw = query.get('limit');
  if (raw === null) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new HttpError(400, 'limit must be a positive integer');
  return Math.min(Number(raw), MAX_LIMIT);
}

function optionalString(body, key) {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== 'string') throw new HttpError(400, `${key} must be a string`);
  return body[key];
}

function optionalDue(body) {
  if (body.due === undefined) return undefined;
  if (!isDue(body.due)) throw new HttpError(400, 'due must be a date in YYYY-MM-DD format or null');
  return body.due;
}

/** Read a UTF-8 file, at most `max` bytes (the first ones, or the last with `tail`); null if missing. */
export function readCapped(file, max, { tail = false } = {}) {
  // No symlinks (O_NOFOLLOW), no blocking on a FIFO (O_NONBLOCK), and only regular files.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const { size } = stat;
    const buffer = Buffer.alloc(Math.min(size, max));
    fs.readSync(fd, buffer, 0, buffer.length, tail ? size - buffer.length : 0);
    return { text: buffer.toString('utf8'), truncated: size > max };
  } finally {
    fs.closeSync(fd);
  }
}

/** The task of an agent run: what follows the last `# Task` heading of its prompt.txt. */
export function taskFromPrompt(prompt) {
  const marker = prompt.lastIndexOf('\n# Task\n');
  const rest = marker >= 0 ? prompt.slice(marker + 8) : '';
  return rest.split('\n# Attachment\n')[0].trim();
}

/** The next run of a routine as an ISO string, or null (disabled or a schedule launchd cannot use). */
function nextRunOf(routine, now = new Date()) {
  if (!routine.enabled) return null;
  try {
    return nextRunAt(routine.schedule, now)?.toISOString() ?? null;
  } catch {
    return null;
  }
}

/** Build the request handler. ctx: {config, store, tracker(), token, expectedHost, origin, spawnRoutine}. */
export function makeRoutes(ctx) {
  const { store } = ctx;

  // The handler supplies a fresh cache for each HTTP request. A failed optional lookup
  // must not make task or routine listings unavailable.
  const projectsFor = async (request) => {
    if (!request.projectNames) {
      request.projectNames = Promise.resolve().then(async () => {
        const tracker = ctx.tracker();
        if (typeof tracker.listProjects !== 'function') return new Map();
        const projects = await tracker.listProjects();
        return new Map(projects.map((project) => [String(project.id), String(project.name)]));
      }).catch(() => new Map());
    }
    return request.projectNames;
  };
  const withProjectName = async (value, request) => {
    if (!value) return value;
    const projects = await projectsFor(request);
    return { ...value, project_name: projects.get(String(value.project ?? '')) ?? String(value.project ?? '') };
  };

  const taskTracker = () => {
    const tracker = ctx.tracker();
    if (typeof tracker.listTasks !== 'function') {
      throw new HttpError(501, `the ${ctx.config.tracker.type} tracker does not support task management`);
    }
    return tracker;
  };

  const routine = (name) => {
    const found = ctx.config.routines.find((r) => r.name === name);
    if (!found) throw new HttpError(404, `unknown routine: ${name}`);
    return found;
  };

  const lockFile = (name) => path.join(ctx.config.logsDir, 'routines', `${name}.lock`);

  /** A run's log file, only if its log_dir is inside the configured logs directory. */
  const runFile = (run, name) => {
    if (!run.log_dir) return null;
    let dir;
    let logs;
    try {
      // Real paths, so a symlinked run directory cannot point outside the logs directory.
      dir = fs.realpathSync(run.log_dir);
      logs = fs.realpathSync(ctx.config.logsDir);
    } catch {
      return null;
    }
    if (!dir.startsWith(`${logs}${path.sep}`)) return null;
    return path.join(dir, name);
  };

  /** The task of an agent run, from its prompt.txt; cached, since prompts never change. */
  const taskCache = new Map();
  const taskOf = (run) => {
    if (run.kind !== 'agent') return '';
    if (taskCache.has(run.id)) return taskCache.get(run.id);
    const file = runFile(run, 'prompt.txt');
    const prompt = file ? readCapped(file, MAX_ANSWER_BYTES) : null;
    const task = prompt ? taskFromPrompt(prompt.text) : '';
    if (prompt) taskCache.set(run.id, task);
    return task;
  };

  /** A run as the API shows it: the stored row plus its repository (the last part of work_dir) and task. */
  const runView = (run, { fullTask = false } = {}) => {
    const task = taskOf(run);
    return {
      ...run,
      repo: run.work_dir ? path.basename(run.work_dir) : null,
      task: fullTask || task.length <= TASK_SUMMARY_CHARS ? task : `${task.slice(0, TASK_SUMMARY_CHARS)}…`,
    };
  };

  /** Events with the name and repository of their run, as the API shows them. */
  const eventViews = (events) => {
    const runs = new Map();
    return events.map((event) => {
      if (!runs.has(event.run_id)) runs.set(event.run_id, store.getRun(event.run_id));
      const run = runs.get(event.run_id);
      return eventView(store, event, run);
    });
  };

  /**
   * Current status of the given task ids in the tracker, as a Map id → status. Trackers
   * that cannot list tasks, or fail, give an empty Map: reports still show, without status.
   */
  const taskStatuses = async (ids) => {
    const unique = [...new Set(ids.filter(Boolean))];
    const tracker = ctx.tracker();
    if (!unique.length || typeof tracker.listTasks !== 'function') return new Map();
    try {
      const tasks = await tracker.listTasks({ ids: unique, status: 'all' });
      return new Map(tasks.map((task) => [String(task.id), task.status]));
    } catch {
      return new Map();
    }
  };

  /** A report's findings with `task_status`, plus how many of its tasks are done. */
  const withTaskStatus = (report, statuses) => {
    const findings = report.findings.map((f) => ({ ...f, task_status: f.task_id ? statuses.get(String(f.task_id)) ?? null : null }));
    const withTasks = findings.filter((f) => f.task_id);
    return {
      ...report,
      findings,
      tasks_total: withTasks.length,
      tasks_done: withTasks.filter((f) => f.task_status === 'done').length,
    };
  };

  return [
    ['GET', /^\/api\/status$/, () => ({
      tracker: ctx.config.tracker.type, routines: ctx.config.routines.length, fullTextSearch: store.fts,
    })],
    ['GET', /^\/api\/dots$/, () => store.listDots()],
    ['GET', /^\/api\/watches$/, (_, query) => {
      const dot = query.get('dot');
      if (dot && !store.getDot(dot)) throw new HttpError(404, `dot not found: ${dot}`);
      return store.listWatches({ dotId: dot ? store.getDot(dot).id : null });
    }],
    ['POST', /^\/api\/watches$/, (_, __, body) => {
      try {
        if (!nonEmpty(body.dot)) throw new HttpError(400, 'dot is required');
        const dot = store.getDot(body.dot);
        if (!dot) throw new HttpError(404, `dot not found: ${body.dot}`);
        return [201, store.createWatch({ dot_id: dot.id, ...validateWatch(body) })];
      } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(400, err.message); }
    }],
    ['GET', /^\/api\/watches\/([^/]+)$/, ([id]) => {
      const watch = store.getWatch(id);
      if (!watch) throw new HttpError(404, `watch not found: ${id}`);
      return watch;
    }],
    ['PATCH', /^\/api\/watches\/([^/]+)$/, ([id], __, body) => {
      if (!store.getWatch(id)) throw new HttpError(404, `watch not found: ${id}`);
      try { return store.updateWatch(id, validateWatch(body, { partial: true })); }
      catch (err) { throw new HttpError(400, err.message); }
    }],
    ['DELETE', /^\/api\/watches\/([^/]+)$/, ([id]) => {
      if (!store.removeWatch(id)) throw new HttpError(404, `watch not found: ${id}`);
      return { id, removed: true };
    }],
    ['POST', /^\/api\/dots$/, (_, __, body) => {
      try {
        const dot = validateDot(body);
        validateDotPersona(ctx.config, dot);
        return [201, store.createDot(dot)];
      } catch (err) { throw new HttpError(/already exists/.test(err.message) ? 409 : 400, err.message); }
    }],
    ['GET', /^\/api\/dots\/([^/]+)$/, ([id]) => {
      const dot = dotView(store, id);
      if (!dot) throw new HttpError(404, `dot not found: ${id}`);
      return dot;
    }],
    ['POST', /^\/api\/dots\/([^/]+)\/(pause|resume)$/, ([id, action]) => {
      const dot = store.setDotPaused(id, action === 'pause');
      if (!dot) throw new HttpError(404, `dot not found: ${id}`);
      return dot;
    }],
    ['PATCH', /^\/api\/dots\/([^/]+)$/, ([id], __, body) => {
      const existing = store.getDot(id);
      if (!existing) throw new HttpError(404, `dot not found: ${id}`);
      try {
        const changes = validateDotUpdate(body);
        if (changes.persona !== undefined || changes.mode !== undefined) {
          validateDotPersona(ctx.config, { ...existing, ...changes });
        }
        return store.updateDot(existing.id, changes);
      } catch (err) { throw new HttpError(/already exists/.test(err.message) ? 409 : 400, err.message); }
    }],
    ['DELETE', /^\/api\/dots\/([^/]+)$/, ([id], query, body) => {
      const withDuties = query.get('with_duties') === 'true' || query.get('with_duties') === '1' || body.with_duties === true;
      let removed;
      try { removed = store.removeDot(id, { withDuties }); }
      catch (err) { throw new HttpError(409, err.message); }
      if (!removed) throw new HttpError(404, `dot not found: ${id}`);
      return { id: removed.id, name: removed.name, removed: true };
    }],
    ['GET', /^\/api\/dots\/([^/]+)\/messages$/, ([id], query) => {
      const dot = store.getDot(id);
      if (!dot) throw new HttpError(404, `dot not found: ${id}`);
      const raw = query.get('limit');
      if (raw !== null && (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 500)) throw new HttpError(400, 'limit must be from 1 to 500');
      let after;
      try { after = validateDutyMessageAfter(query.get('after')); }
      catch (err) { throw new HttpError(400, err.message); }
      return store.listDutyMessages(dot.home_duty_id, Number(raw ?? 50), after);
    }],
    ['POST', /^\/api\/dots\/([^/]+)\/messages$/, ([id], __, body) => {
      const dot = store.getDot(id);
      if (!dot) throw new HttpError(404, `dot not found: ${id}`);
      try {
        return [201, sayToDuty(ctx.config, store, dot.home_duty_id, body.text,
          { author: body.author, spawnDuty: ctx.spawnDuty, spawn: ctx.spawn, env: ctx.env })];
      } catch (err) { throw new HttpError(400, err.message); }
    }],
    ['GET', /^\/api\/duties$/, (_, query) => {
      const status = query.get('status') ?? 'all';
      if (![...DUTY_STATUSES, 'all'].includes(status)) throw new HttpError(400, 'invalid duty status');
      const dotRef = query.get('dot');
      let dotId = null;
      if (dotRef !== null) {
        const dot = store.getDot(dotRef);
        if (!dot) throw new HttpError(404, `dot not found: ${dotRef}`);
        dotId = dot.id;
      }
      return store.listDuties({ status, dotId });
    }],
    ['GET', /^\/api\/duty-runs$/, (_, query) => {
      let options;
      try { options = validateDutyRunsOptions({ after: query.get('after'), limit: query.get('limit'),
        changedSince: query.get('changed_since') }); }
      catch (err) { throw new HttpError(400, err.message); }
      const dotRef = query.get('dot');
      if (dotRef !== null && !dotRef.trim()) throw new HttpError(400, 'dot must not be empty');
      const dot = dotRef === null ? null : store.getDot(dotRef);
      if (dotRef !== null && !dot) throw new HttpError(404, `dot not found: ${dotRef}`);
      return store.listDutyRunsFeed({ ...options, dotId: dot?.id ?? null });
    }],
    ['POST', /^\/api\/duties$/, (_, __, body) => {
      try {
        const duty = validateDuty(body);
        validateDutyPersona(ctx.config, duty);
        const dot_id = duty.dot !== undefined && duty.dot !== null ? resolveDot(store, duty.dot).id : null;
        return [201, store.createDuty({ ...duty, dot_id })];
      }
      catch (err) { throw new HttpError(400, err.message); }
    }],
    ['GET', /^\/api\/duties\/([^/]+)$/, ([id]) => {
      const duty = dutyView(store, id);
      if (!duty) throw new HttpError(404, `duty not found: ${id}`);
      return duty;
    }],
    ['PATCH', /^\/api\/duties\/([^/]+)$/, ([id], __, body) => {
      const existing = store.getDuty(id);
      if (!existing) throw new HttpError(404, `duty not found: ${id}`);
      try {
        const changes = validateDutyUpdate(body);
        if (changes.dot !== undefined) {
          changes.dot_id = changes.dot === null ? null : resolveDot(store, changes.dot).id;
          delete changes.dot;
        }
        if (changes.persona !== undefined || changes.mode !== undefined) {
          validateDutyPersona(ctx.config, { ...existing, ...changes });
        }
        return store.updateDuty(id, changes);
      } catch (err) { throw new HttpError(400, err.message); }
    }],
    ['GET', /^\/api\/duties\/([^/]+)\/messages$/, ([id], query) => {
      if (!store.getDuty(id)) throw new HttpError(404, `duty not found: ${id}`);
      const raw = query.get('limit');
      if (raw !== null && (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 500)) throw new HttpError(400, 'limit must be from 1 to 500');
      let after;
      try { after = validateDutyMessageAfter(query.get('after')); }
      catch (err) { throw new HttpError(400, err.message); }
      return store.listDutyMessages(id, Number(raw ?? 50), after);
    }],
    ['POST', /^\/api\/duties\/([^/]+)\/messages$/, ([id], __, body) => {
      if (!store.getDuty(id)) throw new HttpError(404, `duty not found: ${id}`);
      try {
        return [201, sayToDuty(ctx.config, store, id, body.text,
          { author: body.author, spawnDuty: ctx.spawnDuty, spawn: ctx.spawn, env: ctx.env })];
      }
      catch (err) { throw new HttpError(400, err.message); }
    }],
    ['POST', /^\/api\/duties\/([^/]+)\/(pause|resume)$/, ([id, action]) => {
      if (!store.getDuty(id)) throw new HttpError(404, `duty not found: ${id}`);
      return store.setDutyStatus(id, action === 'pause' ? 'paused' : 'active');
    }],
    ['POST', /^\/api\/duties\/([^/]+)\/wake$/, ([id], __, body) => {
      if (!store.getDuty(id)) throw new HttpError(404, `duty not found: ${id}`);
      let reason;
      try { reason = validateWakeReason(body.reason); } catch (err) { throw new HttpError(400, err.message); }
      try { return store.wakeDuty(id, reason); } catch (err) { throw new HttpError(409, err.message); }
    }],
    ['DELETE', /^\/api\/duties\/([^/]+)$/, ([id]) => {
      let removed;
      try { removed = store.removeDuty(id); }
      catch (err) { throw new HttpError(409, err.message); }
      if (!removed) throw new HttpError(404, `duty not found: ${id}`);
      return { id, removed: true };
    }],
    ['POST', /^\/api\/duties\/([^/]+)\/run$/, ([id], __, body) => {
      if (!store.getDuty(id)) throw new HttpError(404, `duty not found: ${id}`);
      if (isLockHeld(path.join(ctx.config.logsDir, 'duties', `${id}.lock`))) throw new HttpError(409, `duty ${id} is already running`);
      const pid = ctx.spawnDuty(ctx.config, id, body.dry_run === true);
      return [202, { started: true, duty: id, pid }];
    }],

    ['GET', /^\/api\/projects$/, async () => {
      const tracker = ctx.tracker();
      if (typeof tracker.listProjects !== 'function') return [];
      return tracker.listProjects();
    }],
    ['GET', /^\/api\/tasks$/, async (_, query, __, request) => {
      const status = query.get('status');
      if (status !== null && !LIST_STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${LIST_STATUSES.join(', ')}`);
      const doneSince = query.get('done_since');
      if (doneSince !== null) {
        try { parseDoneSince(doneSince); } catch { throw new HttpError(400, 'done_since must be YYYY-MM-DD or an ISO datetime'); }
      }
      let rows = await taskTracker().listTasks({ project: query.get('project'), status: doneSince !== null && status === null ? 'all' : status,
        assignee: query.get('assignee'), doneSince });
      rows = doneSince === null ? rows : filterDoneSince(rows, doneSince);
      const projects = await projectsFor(request);
      return rows.map((task) => ({ ...task, project_name: projects.get(String(task.project ?? '')) ?? String(task.project ?? '') }));
    }],
    ['POST', /^\/api\/tasks$/, async (_, __, body) => {
      if (!nonEmpty(body.project) || !nonEmpty(body.title)) throw new HttpError(400, 'project and title are required');
      const priority = body.priority ?? 'medium';
      if (!TASK_PRIORITIES.includes(priority)) throw new HttpError(400, `priority must be one of ${TASK_PRIORITIES.join(', ')}`);
      const due = optionalDue(body);
      const id = await taskTracker().createTask(body.project.trim(), body.title.trim(),
        optionalString(body, 'notes') ?? '', priority, optionalString(body, 'assignee') ?? '', due);
      return [201, { id }];
    }],
    ['GET', /^\/api\/tasks\/([^/]+)$/, async ([id], __, ___, request) => {
      const task = await taskTracker().getTask(id);
      if (!task) throw new HttpError(404, `task not found: ${id}`);
      return withProjectName(task, request);
    }],
    ['PATCH', /^\/api\/tasks\/([^/]+)$/, async ([id], __, body, request) => {
      const changes = {};
      for (const field of TASK_FIELDS) {
        const value = optionalString(body, field);
        if (value !== undefined) changes[field] = value;
      }
      const due = optionalDue(body);
      if (due !== undefined) changes.due = due;
      if (!Object.keys(changes).length) throw new HttpError(400, `send at least one of ${TASK_FIELDS.join(', ')}, due`);
      if (changes.title !== undefined && !changes.title.trim()) throw new HttpError(400, 'title must not be empty');
      if (changes.status !== undefined && !TASK_STATUSES.includes(changes.status)) {
        throw new HttpError(400, `status must be one of ${TASK_STATUSES.join(', ')}`);
      }
      if (changes.priority !== undefined && !TASK_PRIORITIES.includes(changes.priority)) {
        throw new HttpError(400, `priority must be one of ${TASK_PRIORITIES.join(', ')}`);
      }
      return withProjectName(await taskTracker().updateTask(id, changes), request);
    }],
    ['POST', /^\/api\/tasks\/([^/]+)\/comments$/, async ([id], __, body) => {
      if (!nonEmpty(body.body)) throw new HttpError(400, 'body is required');
      const author = optionalString(body, 'author') ?? 'web';
      return [201, await taskTracker().commentTask(id, author, body.body)];
    }],

    ['GET', /^\/api\/routines$/, async (_, __, ___, request) => {
      const projects = await projectsFor(request);
      return ctx.config.routines.map((r) => ({
        name: r.name,
        mod: r.mod ?? null,
        enabled: r.enabled,
        schedule: r.schedule,
        mode: r.mode,
        dot: r.dot ?? null,
        project: r.project,
        project_name: projects.get(String(r.project)) ?? String(r.project),
        choice: 'size' in r ? `size ${r.size}` : `${r.tool}:${r.model}`,
        running: isLockHeld(lockFile(r.name)),
        last: store.listRuns({ kind: 'routine', name: r.name, limit: 1 })[0] ?? null,
        next_run: nextRunOf(r),
      }));
    }],
    ['GET', /^\/api\/personas$/, () => describeConfiguredPersonas(ctx.config)],
    ['POST', /^\/api\/routines\/([^/]+)\/run$/, ([name]) => {
      routine(name);
      if (isLockHeld(lockFile(name))) throw new HttpError(409, `routine ${name} is already running`);
      const pid = ctx.spawnRoutine(ctx.config, name);
      return [202, { started: true, routine: name, pid }];
    }],

    ['GET', /^\/api\/runs$/, (_, query) => {
      const kind = query.get('kind');
      if (kind !== null && kind !== 'agent' && kind !== 'routine') throw new HttpError(400, 'kind must be agent or routine');
      return store.listRuns({ kind, name: query.get('name'), limit: limitOf(query) }).map((run) => runView(run));
    }],
    ['GET', /^\/api\/runs\/([0-9]+)$/, ([id]) => {
      const run = store.getRun(Number(id));
      if (!run) throw new HttpError(404, `run not found: ${id}`);
      const read = (name, max, options) => {
        const file = runFile(run, name);
        return file ? readCapped(file, max, options) : null;
      };
      const answer = read('answer.md', MAX_ANSWER_BYTES);
      const prompt = read('prompt.txt', MAX_ANSWER_BYTES);
      const log = read('agent.log', MAX_LOG_TAIL_BYTES, { tail: true });
      return {
        ...runView(run, { fullTask: true }),
        answer_path: answer ? runFile(run, 'answer.md') : null,
        answer: answer?.text ?? null,
        answer_truncated: answer?.truncated ?? false,
        prompt: prompt?.text ?? null,
        log_tail: log?.text ?? null,
        events: eventViews(store.listEvents({ runId: run.id, limit: RUN_EVENTS_SHOWN })),
      };
    }],
    ['POST', /^\/api\/runs\/([0-9]+)\/messages$/, ([id], __, body) => {
      const run = store.getRun(Number(id));
      if (!run) throw new HttpError(404, `run not found: ${id}`);
      if (typeof body.message !== 'string' || !body.message.trim()) throw new HttpError(400, 'message is required');
      if (body.message.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `message is longer than ${MAX_MESSAGE_CHARS} characters`);
      if (body.remember !== undefined && typeof body.remember !== 'boolean') throw new HttpError(400, 'remember must be a boolean');
      if (run.status !== 'running') throw new HttpError(409, `run ${id} already finished (${run.status}); nobody will read it`);
      let warning = null;
      const result = sayToRun(store, run, body.message.trim(), {
        remember: body.remember !== false && ctx.config.rememberAnswers,
        memoryMaxBytes: ctx.config.memoryMaxBytes,
        warn: (message) => { warning = message; },
      });
      return [201, { ...eventViews([result])[0], ...(warning ? { warning } : {}) }];
    }],
    ['GET', /^\/api\/events$/, (_, query) => {
      const direction = query.get('direction');
      if (direction !== null && !EVENT_DIRECTIONS.includes(direction)) throw new HttpError(400, `direction must be one of ${EVENT_DIRECTIONS.join(', ')}`);
      const since = query.get('since');
      if (since !== null && !/^[0-9]+$/.test(since)) throw new HttpError(400, 'since must be a non-negative integer');
      const run = query.get('run');
      if (run !== null && !/^[1-9][0-9]*$/.test(run)) throw new HttpError(400, 'run must be a positive integer');
      return eventViews(store.listEvents({
        since: since === null ? 0 : Number(since), runId: run === null ? null : Number(run), direction, limit: limitOf(query, 100),
      }));
    }],
    ['GET', /^\/api\/presence$/, () => {
      const running = store.listRuns({ limit: PRESENCE_RUNS_SCANNED }).filter((run) => run.status === 'running' && !run.dry_run);
      return livePresence(store).map((row) => {
        const agents = running.filter((run) => run.notify === row.session);
        return {
          ...row,
          label: presenceLabel(row),
          agent_count: agents.length,
          agents: agents.map((run) => runView(run)),
          events: eventViews(store.listEvents({ notify: row.session, direction: 'out', limit: PRESENCE_EVENTS_SHOWN })),
        };
      });
    }],
    ['GET', /^\/api\/reports$/, async (_, query) => {
      const reports = store.listReports({ source: query.get('source'), limit: limitOf(query) })
        .map((report) => ({ ...report, findings: store.getReport(report.id).findings }));
      const statuses = await taskStatuses(reports.flatMap((r) => r.findings.map((f) => f.task_id)));
      return reports.map((report) => {
        const { findings, ...summary } = withTaskStatus(report, statuses);
        return summary;
      });
    }],
    ['GET', /^\/api\/reports\/([0-9]+)$/, async ([id]) => {
      const report = store.getReport(Number(id));
      if (!report) throw new HttpError(404, `report not found: ${id}`);
      return withTaskStatus(report, await taskStatuses(report.findings.map((f) => f.task_id)));
    }],

    ['GET', /^\/api\/memory$/, (_, query) => {
      const scope = query.get('scope');
      if (scope !== null && !isValidScope(scope)) throw new HttpError(400, `invalid scope: ${scope}`);
      const scopes = scope === null ? null : [scope];
      const q = query.get('q');
      const limit = limitOf(query);
      return q && q.trim() ? store.searchMemory(q, { scopes, limit }) : store.listMemory({ scopes, limit });
    }],
    ['POST', /^\/api\/memory$/, (_, __, body) => {
      const scope = body.scope ?? 'global';
      if (!isValidScope(scope)) throw new HttpError(400, `invalid scope: ${scope}`);
      if (!nonEmpty(body.text)) throw new HttpError(400, 'text is required');
      return [201, store.addMemory({ scope, text: body.text.trim(), author: optionalString(body, 'author') ?? 'web' })];
    }],
    ['DELETE', /^\/api\/memory\/([0-9]+)$/, ([id]) => {
      if (!store.removeMemory(Number(id))) throw new HttpError(404, `memory note not found: ${id}`);
      return { id: Number(id), removed: true };
    }],
  ];
}

function authorized(req, ctx) {
  if (!ctx.tokenRequired) return true;
  if (!ctx.token) return false;
  const header = req.headers.authorization ?? '';
  if (header.startsWith('Bearer ') && sameSecret(header.slice(7).trim(), ctx.token)) return true;
  return sameSecret(cookieValue(req.headers.cookie, COOKIE_NAME), ctx.token);
}

function serveStatic(req, res, url, ctx) {
  ctx.refreshConfig();
  const rawPath = req.url.split('?', 1)[0];
  if (rawPath === '/' && (req.method === 'GET' || req.method === 'HEAD') && sameSecret(url.searchParams.get('token'), ctx.token)) {
    const secure = ctx.origin.startsWith('https:') ? '; Secure' : '';
    return send(res, 303, '', {
      Location: '/',
      'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(ctx.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`,
    });
  }
  if (!ctx.uiPath) {
    if (rawPath === '/' && req.method === 'GET') return sendJson(res, 200, { name: 'crewboss', api: '/api/', ui: null });
    return sendJson(res, 404, { error: 'not found' });
  }
  let pathname;
  try { pathname = decodeURIComponent(rawPath); } catch { return sendJson(res, 404, { error: 'not found' }); }
  const segments = pathname.split('/').slice(1);
  if (!pathname.startsWith('/') || pathname.includes('\\') || segments.some((s) => s.startsWith('.') || s === '')) {
    if (pathname !== '/') return sendJson(res, 404, { error: 'not found' });
  }
  const relative = pathname === '/' ? 'index.html' : segments.join('/');
  const type = STATIC_TYPES.get(path.extname(relative).toLowerCase());
  if (!type) return sendJson(res, 404, { error: 'not found' });
  const file = path.resolve(ctx.uiPath, relative);
  if (!file.startsWith(`${ctx.uiPath}${path.sep}`)) return sendJson(res, 404, { error: 'not found' });
  let real;
  try {
    real = fs.realpathSync(file);
    if (!real.startsWith(`${ctx.uiRealPath}${path.sep}`) || !fs.statSync(real).isFile()) {
      return sendJson(res, 404, { error: 'not found' });
    }
  } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
  const body = fs.readFileSync(real);
  return send(res, 200, req.method === 'HEAD' ? '' : body, { 'Content-Type': type });
}

async function handle(req, res, ctx) {
  if (!ctx.allowedHosts.has((req.headers.host ?? '').toLowerCase())) {
    return sendJson(res, 403, { error: 'invalid Host header' });
  }
  if (req.headers.origin !== undefined && !ctx.allowedOrigins.has(req.headers.origin)) {
    return sendJson(res, 403, { error: 'cross-origin requests are not allowed' });
  }
  const rawPath = req.url.split('?', 1)[0];
  const url = new URL(req.url, 'http://crewboss.invalid');
  // Route from the raw path so URL normalization cannot turn traversal into an API call.
  if (!rawPath.startsWith('/api/')) return serveStatic(req, res, url, ctx);
  if (!authorized(req, ctx)) return sendJson(res, 401, { error: 'missing or invalid token' });
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPath); } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (decodedPath.includes('\\') || decodedPath.split('/').some((segment) => segment.startsWith('.'))) {
    return sendJson(res, 404, { error: 'not found' });
  }
  ctx.refreshConfig();

  const candidates = ctx.routes.filter(([, pattern]) => pattern.test(url.pathname));
  if (!candidates.length) return sendJson(res, 404, { error: 'not found' });
  const route = candidates.find(([method]) => method === req.method);
  if (!route) return sendJson(res, 405, { error: 'method not allowed' });
  const body = req.method === 'GET' ? {} : await readJson(req);
  const params = route[1].exec(url.pathname).slice(1).map(decodeURIComponent);
  const result = await route[2](params, url.searchParams, body, {});
  const [status, value] = Array.isArray(result) && typeof result[0] === 'number' ? result : [200, result];
  return sendJson(res, status, value);
}

function configMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function errorResponse(res, err, stderr) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  if (err instanceof UnsupportedError) {
    sendJson(res, 501, { error: err.message });
    return;
  }
  if (err instanceof TrackerError) {
    sendJson(res, /not found/.test(err.message) ? 404 : 502, { error: err.message });
    return;
  }
  stderr.write(`crewboss serve: ${err.stack ?? err}\n`);
  sendJson(res, 500, { error: 'internal error' });
}

/**
 * Start the server. Resolves with {server, url, origin, port, token, close()}.
 * The token is `token`, else $CREWBOSS_TOKEN, else a random one when required. `publicUrl` (required with
 * 0.0.0.0 or ::) is the address people open: its Host and Origin become the only valid ones.
 */
export async function startServer(config, {
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  publicUrl = null,
  ui = undefined,
  uiBase = process.cwd(),
  token = null,
  noToken = false,
  env = process.env,
  store = undefined,
  tracker = undefined,
  spawnRoutine = spawnRoutineProcess,
  spawnDuty = spawnDutyProcess,
  stderr = process.stderr,
} = {}) {
  const uiPath = ui === undefined
    ? validateUi(config.uiValue, config.root, config.mods)
    : validateUi(ui, uiBase, config.mods);
  const tokenDisabled = noToken || env.CREWBOSS_NO_TOKEN === '1';
  const tokenRequired = !tokenDisabled && (Boolean(publicUrl) || !isLoopback(host));
  const configuredToken = token || env.CREWBOSS_TOKEN || null;
  const secret = tokenDisabled ? null : configuredToken || (tokenRequired ? generateToken() : null);
  const publicOrigin = publicUrl ? parsePublicUrl(publicUrl) : null;
  if (!publicOrigin && isWildcard(host)) {
    throw new Error(`listening on ${host} needs a public URL (the address people will open)`);
  }
  const db = store ?? openStore(config.root);
  let activeTracker = tracker ?? null;
  let configStamp = configMtime(config.path);
  const ctx = {
    config,
    uiPath,
    uiRealPath: uiPath ? fs.realpathSync(uiPath) : null,
    store: db,
    token: secret,
    tokenRequired,
    env,
    spawnRoutine,
    spawnDuty,
    tracker: () => {
      activeTracker ??= makeTracker(ctx.config.tracker, ctx.config.root, { store: db });
      return activeTracker;
    },
    /**
     * Reload crewboss.json when it changed on disk, so new routines or a new tracker show up
     * without restarting. An invalid file keeps the last good config and is reported once.
     */
    refreshConfig: () => {
      const stamp = configMtime(config.path);
      if (stamp === configStamp) return;
      configStamp = stamp;
      try {
        const next = loadConfig(config.path, { ui, uiBase });
        if (next.root !== ctx.config.root) {
          throw new Error(`root changed from ${ctx.config.root} to ${next.root}; restart crewboss serve to use it`);
        }
        const nextUiPath = ui === undefined ? validateUi(next.uiValue, next.root, next.mods) : validateUi(ui, uiBase, next.mods);
        const nextUiRealPath = nextUiPath ? fs.realpathSync(nextUiPath) : null;
        ctx.config = next;
        if (ui === undefined) {
          ctx.uiPath = nextUiPath;
          ctx.uiRealPath = nextUiRealPath;
        }
        if (!tracker) activeTracker = null;
      } catch (err) {
        stderr.write(`crewboss serve: keeping the previous configuration: ${err.message}\n`);
      }
    },
  };
  ctx.routes = makeRoutes(ctx);
  const server = http.createServer((req, res) => {
    handle(req, res, ctx).catch((err) => errorResponse(res, err, stderr));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (err) {
    if (!store) db.close();
    throw err;
  }
  const actualPort = server.address().port;
  const addresses = allowedAddresses({ host, port: actualPort, publicUrl: publicOrigin });
  ctx.allowedHosts = new Set(addresses.hosts);
  ctx.allowedOrigins = new Set(addresses.origins);
  ctx.origin = addresses.origin;
  return {
    server,
    port: actualPort,
    token: secret,
    origin: ctx.origin,
    uiPath: ctx.uiPath,
    url: secret && tokenRequired ? `${ctx.origin}/?token=${encodeURIComponent(secret)}` : ctx.origin,
    close: () => new Promise((resolve) => {
      server.close(() => {
        if (!store) db.close();
        resolve();
      });
      server.closeAllConnections();
    }),
  };
}
