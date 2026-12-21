import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const TIMEOUT_MS = 10_000;
const MEMORY_METHODS = new Set(['addMemory', 'getMemory', 'listMemory', 'listDurableMemory', 'searchMemory', 'removeMemory']);

/** Async memory-only view over the normal store or the one active provider mod. */
export function withMemoryStore(store, config, { env = process.env, spawn = nodeSpawn, onError = null } = {}) {
  const active = Object.values(config?.mods ?? {}).find((mod) => mod.memoryEnabled);
  if (!active) return new Proxy(store, {
    get(target, property, receiver) {
      if (MEMORY_METHODS.has(property)) return (...args) => Promise.resolve(Reflect.get(target, property, target).apply(target, args));
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  let child = null;
  let lines = null;
  let serial = 0;
  let pending = new Map();
  const setReferenced = (referenced) => {
    const method = referenced ? 'ref' : 'unref';
    child?.[method]?.();
    child?.stdin?.[method]?.();
    child?.stdout?.[method]?.();
  };
  const refreshReferences = () => setReferenced(pending.size > 0);
  const start = () => {
    if (child && child.exitCode === null && !child.killed) return;
    fs.mkdirSync(path.join(config.logsDir, 'mods'), { recursive: true });
    const log = fs.openSync(path.join(config.logsDir, 'mods', `${active.name}-memory.log`), 'a');
    child = spawn(active.memory.command[0], active.memory.command.slice(1), {
      cwd: config.root,
      env: { ...env, CREWBOSS_CONFIG: config.path, CREWBOSS_MOD_DIR: active.dir },
      stdio: ['pipe', 'pipe', log],
    });
    fs.closeSync(log);
    lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let response;
      try { response = JSON.parse(line); } catch { failAll(new Error('memory provider returned invalid JSON')); return; }
      const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id);
      clearTimeout(request.timer);
      refreshReferences();
      if (response.error !== undefined) request.reject(new Error(String(response.error)));
      else request.resolve(response.result);
    });
    const startedChild = child;
    const died = (code, signal) => {
      if (child === startedChild) child = null;
      failAll(new Error(`memory provider ${active.name} exited${code === null ? ` (${signal})` : ` (${code})`}`));
    };
    child.once('error', (err) => failAll(new Error(`memory provider ${active.name}: ${err.message}`)));
    child.once('close', died);
    child.once('spawn', refreshReferences);
  };
  const failAll = (error) => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
    refreshReferences();
  };
  const request = (op, input = {}) => {
    start();
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(`memory provider ${active.name} timed out after ${TIMEOUT_MS} ms (${op})`);
        child?.kill?.('SIGTERM');
        child = null;
        failAll(error);
      }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      refreshReferences();
      const write = () => {
        if (!pending.has(id) || !child) return;
        try { child.stdin.write(`${JSON.stringify({ id, op, input })}\n`); }
        catch (err) { clearTimeout(timer); pending.delete(id); refreshReferences(); reject(err); }
      };
      if (child.pid === undefined) write();
      else child.once('spawn', write);
      });
  };
  const close = () => {
    process.removeListener('exit', close);
    lines?.close();
    child?.kill?.('SIGTERM');
    child = null;
    failAll(new Error(`memory provider ${active.name} stopped`));
  };
  process.once('exit', close);
  const provider = {
    async addMemory(input) { return request('add', input); },
    async getMemory(id) { return request('get', { id: String(id) }); },
    async listMemory({ scopes = null, limit = 50 } = {}) { return request('list', { scopes, limit }); },
    async listDurableMemory({ scopes = null } = {}) { return request('list_durable', { scopes }); },
    async searchMemory(query, { scopes = null, limit = 20 } = {}) { return request('search', { query, scopes, limit }); },
    async removeMemory(id) { return request('remove', { id: String(id) }); },
    close,
  };
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'closeMemoryProvider') return () => provider.close();
      if (MEMORY_METHODS.has(property)) return provider[property].bind(provider);
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
