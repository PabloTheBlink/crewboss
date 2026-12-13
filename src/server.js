/**
 * `crewboss serve`: the integrated web panel at `/`, JSON API under `/api`, and active mod UIs at `/mods/<mod>/`.
 *
 * Security, even on localhost (other sites in the browser can reach it):
 * - all API and mod UI requests require an authenticated store user (Bearer token, session cookie,
 *   or configured trusted proxy header from loopback only); no anonymous access except /health and login assets;
 * - every operation enforces its minimum role (read < operator < owner);
 * - the Host header must be exactly the configured host and port (DNS rebinding);
 * - a foreign Origin is refused, and writes must send JSON with its Content-Type;
 * - strict security headers (CSP 'self', same-origin framing only, no sniffing, no referrer).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isLoopbackAddress } from './auth.js';
import { loadConfig } from './config.js';
import { startChannelDelivery } from './channels.js';
import { SyncError, UnsupportedError } from './errors.js';
import { buildHttpRoutes, buildRegistrySchema, OperationError, ParamsError, serveOperationContext } from './operations.js';
import { spawnMemberRun, spawnTaskRun, spawnTeamRun, syncConfigTasks } from './recurring.js';
import { MAX_ANSWER_BYTES, readCapped, taskFromPrompt } from './rundir.js';
import { openStore } from './store.js';
import { startScheduler } from './scheduler.js';
import { superviseServices } from './services.js';
import { startEventStream } from './stream.js';

export { MAX_ANSWER_BYTES, readCapped, taskFromPrompt };

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;
export const COOKIE_NAME = 'crewboss_token';
export const WEB_DIR = path.resolve(fileURLToPath(new URL('../web', import.meta.url)));
/** The session cookie lasts 30 days; resetting or removing the user's token invalidates it immediately. */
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
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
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
    + 'anyone with a valid user token can access crewboss according to their role';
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

const hostLiteral = (host) => (host.includes(':') ? `[${host}]` : host);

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

function spawnTaskProcess(config, id, dryRun = false) {
  return spawnTaskRun(config, id, { dryRun });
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
  const taskCache = ctx.taskCache ?? new Map();
  return buildHttpRoutes((req) => serveOperationContext({ ...ctx, taskCache }, { actor: req?.actor }));
}

const BOOTSTRAP_MESSAGE = 'no users configured; create the first owner with: crewboss user add <name> --role owner';

/**
 * Authenticate an HTTP request in strict order:
 * 1. `Authorization: Bearer <token>` or per-user session cookie `crewboss_token`;
 * 2. configured `server.trusted_identity_header` ONLY when TCP peer is loopback (`proxy:<header>`).
 * Refuses all access when no users exist in the store.
 */
export function authenticateRequest(req, ctx) {
  if (ctx.store.countUsers() === 0) {
    return { ok: false, status: 401, error: BOOTSTRAP_MESSAGE, bootstrapRequired: true };
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const user = token ? ctx.store.findUserByToken(token) : null;
    if (user) return { ok: true, actor: { ...user, auth: 'bearer', authenticated: true } };
    return { ok: false, status: 401, error: 'invalid token' };
  }

  const cookieToken = cookieValue(req.headers.cookie, COOKIE_NAME);
  if (cookieToken) {
    const user = ctx.store.findUserByToken(cookieToken);
    if (user) return { ok: true, actor: { ...user, auth: 'cookie', authenticated: true } };
    // Fall through to trusted proxy header only if configured and loopback; else report invalid cookie.
  }

  const proxyHeaderName = ctx.config.server?.trusted_identity_header ?? null;
  if (proxyHeaderName && isLoopbackAddress(req.socket?.remoteAddress)) {
    const rawHeader = req.headers[proxyHeaderName.toLowerCase()];
    if (typeof rawHeader === 'string' && rawHeader.trim()) {
      const identity = `proxy:${rawHeader.trim()}`;
      const user = ctx.store.getUserByIdentity(identity);
      if (user) return { ok: true, actor: { ...user, auth: 'proxy', authenticated: true } };
      return {
        ok: false,
        status: 401,
        error: `unknown proxy identity '${identity}'; add it with: crewboss user identity-add <user> ${identity}`,
      };
    }
  }

  return { ok: false, status: 401, error: cookieToken ? 'invalid or expired session token' : 'authentication required' };
}

function sessionCookieHeader(token, ctx, { clear = false } = {}) {
  const secure = ctx.origin?.startsWith('https:') ? '; Secure' : '';
  if (clear) return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`;
}

function setSessionCookieRedirect(res, location, token, ctx) {
  return send(res, 303, '', {
    Location: location,
    'Set-Cookie': sessionCookieHeader(token, ctx),
  });
}

function serveStaticDir(req, res, rawSubPath, rootPath, realRootPath) {
  let pathname;
  try { pathname = decodeURIComponent(rawSubPath); } catch { return sendJson(res, 404, { error: 'not found' }); }
  const segments = pathname.split('/').slice(1);
  if (!pathname.startsWith('/') || pathname.includes('\\') || segments.some((s) => s.startsWith('.') || s === '')) {
    if (pathname !== '/') return sendJson(res, 404, { error: 'not found' });
  }
  const relative = pathname === '/' ? 'index.html' : segments.join('/');
  const type = STATIC_TYPES.get(path.extname(relative).toLowerCase());
  if (!type) return sendJson(res, 404, { error: 'not found' });
  const file = path.resolve(rootPath, relative);
  if (!file.startsWith(`${rootPath}${path.sep}`)) return sendJson(res, 404, { error: 'not found' });
  let real;
  try {
    real = fs.realpathSync(file);
    if (!real.startsWith(`${realRootPath}${path.sep}`) || !fs.statSync(real).isFile()) {
      return sendJson(res, 404, { error: 'not found' });
    }
  } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
  const body = fs.readFileSync(real);
  return send(res, 200, req.method === 'HEAD' ? '' : body, { 'Content-Type': type });
}

function resolveModUis(config) {
  const map = new Map();
  for (const ui of config.uis ?? []) {
    const dir = path.resolve(ui.dir);
    map.set(ui.mod, { ...ui, dir, realDir: fs.realpathSync(dir) });
  }
  return map;
}

function serveStatic(req, res, url, ctx) {
  ctx.refreshConfig();
  const rawPath = req.url.split('?', 1)[0];
  if (rawPath === '/' && (req.method === 'GET' || req.method === 'HEAD') && url.searchParams.has('token')) {
    const rawToken = url.searchParams.get('token');
    const user = rawToken ? ctx.store.findUserByToken(rawToken) : null;
    if (!user) return sendJson(res, 401, { error: 'invalid token' });
    return setSessionCookieRedirect(res, '/', rawToken, ctx);
  }
  if (rawPath.startsWith('/mods/')) {
    const auth = authenticateRequest(req, ctx);
    if (!auth.ok) {
      return sendJson(res, auth.status, {
        error: auth.error,
        ...(auth.bootstrapRequired ? { bootstrap_required: true } : {}),
      });
    }
    const rest = rawPath.slice('/mods/'.length);
    const slash = rest.indexOf('/');
    const rawMod = slash === -1 ? rest : rest.slice(0, slash);
    let modName;
    try { modName = decodeURIComponent(rawMod); } catch { return sendJson(res, 404, { error: 'not found' }); }
    const modUi = ctx.modUis.get(modName);
    if (!modUi) return sendJson(res, 404, { error: 'not found' });
    if (slash === -1) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
      return send(res, 301, '', { Location: `/mods/${encodeURIComponent(modName)}/` });
    }
    return serveStaticDir(req, res, rest.slice(slash), modUi.dir, modUi.realDir);
  }
  // Static login/panel assets are served without auth so the browser can render the login screen.
  return serveStaticDir(req, res, rawPath, ctx.webPath, ctx.webRealPath);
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
  if (rawPath === '/health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    return send(res, 200, req.method === 'HEAD' ? '' : `${JSON.stringify({ ok: true })}\n`, {
      'Content-Type': 'application/json; charset=utf-8',
    });
  }
  // Route from the raw path so URL normalization cannot turn traversal into an API call.
  if (!rawPath.startsWith('/api/')) return serveStatic(req, res, url, ctx);

  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPath); } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (decodedPath.includes('\\') || decodedPath.split('/').some((segment) => segment.startsWith('.'))) {
    return sendJson(res, 404, { error: 'not found' });
  }
  ctx.refreshConfig();

  if (url.pathname === '/api/auth/login') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (ctx.store.countUsers() === 0) {
      return sendJson(res, 401, { error: BOOTSTRAP_MESSAGE, bootstrap_required: true });
    }
    const body = await readJson(req);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const user = token ? ctx.store.findUserByToken(token) : null;
    if (!user) return sendJson(res, 401, { error: 'invalid token' });
    return send(res, 200, `${JSON.stringify({ ...user, auth: 'cookie' })}\n`, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': sessionCookieHeader(token, ctx),
    });
  }
  if (url.pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    return send(res, 200, `${JSON.stringify({ ok: true })}\n`, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': sessionCookieHeader('', ctx, { clear: true }),
    });
  }

  const auth = authenticateRequest(req, ctx);
  if (!auth.ok) {
    return sendJson(res, auth.status, {
      error: auth.error,
      ...(auth.bootstrapRequired ? { bootstrap_required: true } : {}),
    });
  }

  if (url.pathname === '/api/schema') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    return sendJson(res, 200, buildRegistrySchema());
  }
  if (url.pathname === '/api/stream') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    if (!ctx.stream?.attach(req, res, SECURITY_HEADERS)) {
      return sendJson(res, 400, { error: 'invalid Last-Event-ID' });
    }
    return undefined;
  }

  const candidates = ctx.routes.filter(([, pattern]) => pattern.test(url.pathname));
  if (!candidates.length) return sendJson(res, 404, { error: 'not found' });
  const route = candidates.find(([method]) => method === req.method);
  if (!route) return sendJson(res, 405, { error: 'method not allowed' });
  const body = req.method === 'GET' ? {} : await readJson(req);
  const params = route[1].exec(url.pathname).slice(1).map(decodeURIComponent);
  const result = await route[2](params, url.searchParams, body, { actor: auth.actor });
  const [status, value] = Array.isArray(result) && typeof result[0] === 'number' ? result : [200, result];
  sendJson(res, status, value);
}

function configMtime(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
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
  if (err instanceof SyncError) {
    sendJson(res, /not found/.test(err.message) ? 404 : 502, { error: err.message });
    return;
  }
  stderr.write(`crewboss serve: ${err.stack ?? err}\n`);
  sendJson(res, 500, { error: 'internal error' });
}

/**
 * Start the server. Resolves with {server, stream, url, origin, port, needsBootstrap, close()}.
 * `publicUrl` (required with 0.0.0.0 or ::) is the address people open: its Host and Origin become the only valid ones.
 */
export async function startServer(config, {
  env = process.env,
  store = undefined,
  syncExtensions = undefined,
  syncSpawn = undefined,
  syncKill = undefined,
  spawnTask = spawnTaskProcess,
  spawnTeam = spawnTeamProcess,
  spawnMember = spawnMemberProcess,
  spawn = nodeSpawn,
  kill = undefined,
  isAlive = undefined,
  stopGraceMs = undefined,
  sleep = undefined,
  getRunner = undefined,
  git = undefined,
  fetch = undefined,
  lock = undefined,
  which = undefined,
  platform = undefined,
  unitDir = undefined,
  agentsDir = undefined,
  binPath = undefined,
  checkWritable = undefined,
  approvalPollTimeoutMs = undefined,
  approvalPollIntervalMs = undefined,
  stderr = process.stderr,
  schedulerOptions = {},
  serviceOptions = {},
  channelOptions = {},
  streamOptions = {},
  clock = undefined,
  webDir = WEB_DIR,
  createServer = http.createServer,
} = {}) {
  const effectiveClock = clock ?? channelOptions.clock ?? schedulerOptions.clock ?? serviceOptions.clock ?? Date.now;
  const host = config.server?.host ?? DEFAULT_HOST;
  const port = config.server?.port ?? DEFAULT_PORT;
  const publicUrl = config.server?.public_url ?? null;
  const webPath = path.resolve(webDir);
  const webRealPath = fs.realpathSync(webPath);
  const modUis = resolveModUis(config);
  const publicOrigin = publicUrl ? parsePublicUrl(publicUrl) : null;
  if (!publicOrigin && isWildcard(host)) {
    throw new Error(`listening on ${host} needs a public URL (the address people will open)`);
  }
  const db = store ?? openStore(config.root);
  syncConfigTasks(db, config);
  let scheduler;
  let services;
  let channels;
  let stream;
  let configStamp = configMtime(config.path);
  const startedAtIso = new Date(effectiveClock()).toISOString();
  let lastPassAt = null;
  let lastPassDurationMs = null;
  const buildServeStatus = () => ({
    pid: process.pid,
    started_at: startedAtIso,
    updated_at: new Date(effectiveClock()).toISOString(),
    last_pass_at: lastPassAt,
    last_pass_duration_ms: lastPassDurationMs,
    services: services?.snapshot() ?? [],
  });
  const persistServeStatus = () => {
    try {
      if (!db.closed) db.setMeta('serve_status', JSON.stringify(buildServeStatus()));
    } catch { /* Store may already be closed during shutdown. */ }
  };
  const ctx = {
    config,
    webPath,
    webRealPath,
    modUis,
    store: db,
    syncExtensions,
    syncSpawn,
    syncKill,
    env,
    spawnTask,
    spawnTeam,
    spawnMember,
    spawn,
    kill,
    isAlive,
    stopGraceMs,
    sleep,
    getRunner,
    git,
    fetch,
    lock,
    which,
    platform,
    unitDir,
    agentsDir,
    binPath,
    checkWritable,
    approvalPollTimeoutMs,
    approvalPollIntervalMs,
    serveStatus: buildServeStatus,
    taskCache: new Map(),
    stderr,
    clock: effectiveClock,
    /**
     * Reload crewboss.json when it changed on disk, so new recurring tasks or sync config show up
     * without restarting. An invalid file keeps the last good config and is reported once.
     */
    refreshConfig: () => {
      const stamp = configMtime(config.path);
      if (stamp === configStamp) return;
      configStamp = stamp;
      try {
        const next = loadConfig(config.path);
        if (next.root !== ctx.config.root) {
          throw new Error(`root changed from ${ctx.config.root} to ${next.root}; restart crewboss serve to use it`);
        }
        const sameAddr = next.server?.host === ctx.config.server?.host
          && next.server?.port === ctx.config.server?.port
          && next.server?.public_url === ctx.config.server?.public_url;
        if (!sameAddr) {
          throw new Error('server address changed; restart crewboss serve to use it');
        }
        const nextModUis = resolveModUis(next);
        ctx.config = next;
        syncConfigTasks(db, next);
        ctx.modUis = nextModUis;
        services?.reconcile(next);
        scheduler?.setConfig(next);
      } catch (err) {
        stderr.write(`crewboss serve: keeping the previous configuration: ${err.message}\n`);
      }
    },
  };
  ctx.routes = makeRoutes(ctx);
  ctx.triggerScheduler = () => scheduler?.trigger();
  const server = createServer((req, res) => {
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
  stream = startEventStream(db, {
    stderr,
    clock: effectiveClock,
    getLogsDir: () => ctx.config.logsDir,
    ...streamOptions,
  });
  ctx.stream = stream;
  channels = startChannelDelivery(ctx, { stderr, clock: effectiveClock, ...channelOptions });
  services = superviseServices(config, {
    env,
    stderr,
    clock: effectiveClock,
    ...serviceOptions,
    onChannelStart: (channel, child) => channels.attach(channel, child),
    onStateChange: () => persistServeStatus(),
  });
  persistServeStatus();
  scheduler = startScheduler(config, {
    store: db,
    env,
    stderr,
    clock: effectiveClock,
    beforePass: ctx.refreshConfig,
    onPassComplete: ({ endedAt, durationMs }) => {
      lastPassAt = endedAt;
      lastPassDurationMs = durationMs;
      persistServeStatus();
    },
    ...schedulerOptions,
  });
  const actualPort = server.address().port;
  const addresses = allowedAddresses({ host, port: actualPort, publicUrl: publicOrigin });
  ctx.allowedHosts = new Set(addresses.hosts);
  ctx.allowedOrigins = new Set(addresses.origins);
  ctx.origin = addresses.origin;
  return {
    server,
    stream,
    port: actualPort,
    origin: ctx.origin,
    url: ctx.origin,
    needsBootstrap: db.countUsers() === 0,
    close: async () => {
      stream.stop();
      await channels.stop();
      await scheduler.stop();
      await services.stop();
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      if (!store) db.close();
    },
  };
}
