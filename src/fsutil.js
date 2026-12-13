import fs from 'node:fs';
import path from 'node:path';
import { execFile as nodeExecFile, execFileSync } from 'node:child_process';

export const FIND_BINARY_HEADER_BYTES = 4096;
export const FIND_BINARY_TTL_MS = 60_000;

const MAX_CACHE_ENTRIES = 1024;
const MISE_SHIM_RE = /\bmise\s+(?:use|x|exec)\b/;
const binaryCache = new Map();

export function clearFindBinaryCache() {
  binaryCache.clear();
}

function isFileWith(p, io = fs) {
  try {
    return io.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isFile(p) {
  return isFileWith(p, fs);
}

export function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isMiseShimHeader(buf, bytesRead) {
  // Skip the mise shim check unless the file begins with a shebang (`#!`).
  if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
  return MISE_SHIM_RE.test(buf.toString('utf8', 0, bytesRead));
}

function readHeaderSync(file, io) {
  const fd = io.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(FIND_BINARY_HEADER_BYTES);
    const bytesRead = io.readSync(fd, buf, 0, FIND_BINARY_HEADER_BYTES, 0);
    return { buf, bytesRead };
  } finally {
    io.closeSync(fd);
  }
}

async function readHeaderAsync(file, io) {
  const fh = await io.open(file, 'r');
  try {
    const buf = Buffer.alloc(FIND_BINARY_HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, FIND_BINARY_HEADER_BYTES, 0);
    return { buf, bytesRead };
  } finally {
    await fh.close();
  }
}

function cacheKey(name, env) {
  return `${name}\0${env?.PATH ?? ''}`;
}

function readCache(cache, key, nowMs, ttlMs) {
  if (!cache || ttlMs <= 0) return { hit: false, value: null };
  const entry = cache.get(key);
  if (!entry) return { hit: false, value: null };
  if (nowMs < entry.expiresAt) return { hit: true, value: entry.value };
  cache.delete(key);
  return { hit: false, value: null };
}

function writeCache(cache, key, value, nowMs, ttlMs) {
  if (!cache || ttlMs <= 0) return;
  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, entry] of cache) {
      if (nowMs >= entry.expiresAt) cache.delete(k);
    }
    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  }
  cache.set(key, { value, expiresAt: nowMs + ttlMs });
}

function execFileAsyncDefault(file, args, options) {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** Find an executable in PATH, like `which`. Returns its absolute path or null. */
export function findBinary(name, env = process.env, {
  fs: io = fs,
  execFile = execFileSync,
  now = Date.now,
  ttlMs = FIND_BINARY_TTL_MS,
  cache = binaryCache,
} = {}) {
  const key = cacheKey(name, env);
  const nowMs = now();
  const cached = readCache(cache, key, nowMs, ttlMs);
  if (cached.hit) return cached.value;

  const xOk = (io.constants ?? fs.constants).X_OK;
  let result = null;
  for (const dir of (env?.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      io.accessSync(candidate, xOk);
      if (!isFileWith(candidate, io)) continue;
      // mise-generated shims may run `mise use -g` before dispatching. In a
      // read-only sandbox that global activation can fail even when the tool
      // is already installed. Resolve that shim to mise's concrete executable.
      try {
        const { buf, bytesRead } = readHeaderSync(candidate, io);
        if (isMiseShimHeader(buf, bytesRead)) {
          const resolved = String(execFile('mise', ['which', name], {
            env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
          }) ?? '').trim();
          if (resolved && isFileWith(resolved, io)) {
            result = io.realpathSync(resolved);
            break;
          }
        }
      } catch {
        // Fall through to the PATH entry when mise is unavailable or cannot resolve it.
      }
      result = candidate;
      break;
    } catch {
      // not here
    }
  }
  writeCache(cache, key, result, nowMs, ttlMs);
  return result;
}

/** Non-blocking variant of `findBinary`, sharing the same per-(name, PATH) memo cache. */
export async function findBinaryAsync(name, env = process.env, {
  fs: io = fs.promises,
  execFile = execFileAsyncDefault,
  now = Date.now,
  ttlMs = FIND_BINARY_TTL_MS,
  cache = binaryCache,
} = {}) {
  const key = cacheKey(name, env);
  const nowMs = now();
  const cached = readCache(cache, key, nowMs, ttlMs);
  if (cached.hit) return cached.value;

  const xOk = (io.constants ?? fs.constants).X_OK;
  let result = null;
  for (const dir of (env?.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      await io.access(candidate, xOk);
      const stat = await io.stat(candidate);
      if (!stat.isFile()) continue;
      try {
        const { buf, bytesRead } = await readHeaderAsync(candidate, io);
        if (isMiseShimHeader(buf, bytesRead)) {
          const resolved = String(await execFile('mise', ['which', name], {
            env, encoding: 'utf8', maxBuffer: 64 * 1024,
          }) ?? '').trim();
          if (resolved) {
            const resolvedStat = await io.stat(resolved);
            if (resolvedStat.isFile()) {
              result = await io.realpath(resolved);
              break;
            }
          }
        }
      } catch {
        // Fall through to the PATH entry when mise is unavailable or cannot resolve it.
      }
      result = candidate;
      break;
    } catch {
      // not here
    }
  }
  writeCache(cache, key, result, now(), ttlMs);
  return result;
}

export function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}
