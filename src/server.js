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
import { spawnDutyRun, spawnMemberRun, spawnTeamRun } from './duties.js';
import { TrackerError, UnsupportedError } from './errors.js';
import { buildHttpRoutes, OperationError, ParamsError } from './operations.js';
import { MAX_ANSWER_BYTES, readCapped, taskFromPrompt } from './rundir.js';
import { openStore } from './store.js';
import { makeTracker } from './trackers/index.js';
import { BIN_PATH } from './units.js';

export { MAX_ANSWER_BYTES, readCapped, taskFromPrompt };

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

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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

function spawnTeamProcess(config, id, dryRun = false) {
  return spawnTeamRun(config, id, { dryRun });
}

function spawnMemberProcess(config, ref, dryRun = false) {
  return spawnMemberRun(config, ref, { dryRun });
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

/** Generate all HTTP API routes directly from the shared operations registry. */
export function makeRoutes(ctx) {
  const taskCache = new Map();
  const taskTracker = () => {
    const tracker = ctx.tracker();
    if (typeof tracker.listTasks !== 'function') {
      throw new OperationError(501, `the ${ctx.config.tracker.type} tracker does not support task management`);
    }
    return tracker;
  };
  const listProjects = async () => {
    const tracker = ctx.tracker();
    return typeof tracker.listProjects === 'function' ? tracker.listProjects() : [];
  };
  return buildHttpRoutes(() => ({
    config: ctx.config,
    store: ctx.store,
    taskTracker,
    listProjects,
    taskCache,
    spawn: ctx.spawn ?? nodeSpawn,
    spawnRoutine: ctx.spawnRoutine,
    spawnDuty: ctx.spawnDuty,
    spawnTeam: ctx.spawnTeam,
    spawnMember: ctx.spawnMember,
    env: ctx.env ?? process.env,
    stderr: ctx.stderr ?? process.stderr,
  }));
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
  if (err instanceof ParamsError) {
    sendJson(res, 400, { error: err.message });
    return;
  }
  if (err instanceof OperationError) {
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
  spawnTeam = spawnTeamProcess,
  spawnMember = spawnMemberProcess,
  spawn = nodeSpawn,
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
    spawnTeam,
    spawnMember,
    spawn,
    stderr,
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
