/** Supervise activated mod services and channels as children of serve. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stableNodeCommand } from './node-command.js';
import { serviceCommand } from './service-command.js';

export function superviseServices(config, { spawn = nodeSpawn, timers = globalThis, clock = Date.now,
  env = process.env, stderr = process.stderr, nodeCommand = stableNodeCommand({ env }), onChannelStart = () => () => {} } = {}) {
  const active = new Map();
  const pendingStops = new Set();
  let currentConfig = config;
  let stopped = false;

  function start(service, state) {
    if (stopped || state.stopping) return;
    let fd;
    try {
      const channel = state.kind === 'channel';
      const logDir = path.join(currentConfig.logsDir, channel ? 'channels' : 'services');
      fs.mkdirSync(logDir, { recursive: true });
      fd = fs.openSync(path.join(logDir, `${service.name}.log`), 'a');
      const [command, ...args] = serviceCommand(service, { env, nodeCommand });
      state.startedAt = clock();
      state.child = spawn(command, args, { cwd: currentConfig.root,
        env: { ...env, CREWBOSS_CONFIG: currentConfig.path, CREWBOSS_MOD_DIR: service.modDir,
          ...(channel ? { CREWBOSS_CHANNEL: service.name } : {}) },
        stdio: channel ? ['pipe', 'pipe', fd] : ['ignore', fd, fd] });
      const child = state.child;
      if (channel) state.dispose = onChannelStart(service, child, currentConfig) ?? (() => {});
      const ended = () => {
        if (state.child !== child) return;
        state.dispose?.();
        state.dispose = null;
        state.child = null;
        if (stopped || state.stopping) return;
        const uptime = clock() - state.startedAt;
        const delay = uptime >= 600_000 ? 10_000 : state.delay;
        state.delay = uptime >= 600_000 ? 20_000 : Math.min(state.delay * 2, 300_000);
        state.restartTimer = timers.setTimeout(() => { state.restartTimer = null; start(service, state); }, delay);
        state.restartTimer?.unref?.();
      };
      child.once('error', (err) => { stderr.write(`${state.kind} ${service.name}: ${err.message}\n`); ended(); });
      child.once('exit', ended);
      child.once('close', ended);
    } catch (err) {
      stderr.write(`${state.kind} ${service.name}: ${err.message}\n`);
      const delay = state.delay;
      state.delay = Math.min(state.delay * 2, 300_000);
      state.restartTimer = timers.setTimeout(() => { state.restartTimer = null; start(service, state); }, delay);
      state.restartTimer?.unref?.();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  function stopState(state) {
    state.stopping = true;
    state.dispose?.();
    state.dispose = null;
    if (state.restartTimer) timers.clearTimeout(state.restartTimer);
    if (!state.child) return Promise.resolve();
    return new Promise((resolve) => {
      const child = state.child;
      const killTimer = timers.setTimeout(() => { if (state.child === child) child.kill('SIGKILL'); }, 10_000);
      killTimer?.unref?.();
      let done = false;
      const finish = () => { if (done) return; done = true; timers.clearTimeout(killTimer); resolve(); };
      child.once('exit', finish);
      child.once('close', finish);
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
  }

  function reconcile(next = currentConfig) {
    currentConfig = next;
    const desired = new Map([
      ...(next.services ?? []).map((service) => [`service:${service.name}`, { ...service, kind: 'service' }]),
      ...(next.channels ?? []).map((channel) => [`channel:${channel.name}`, { ...channel, kind: 'channel' }]),
    ]);
    const stopping = [];
    const replacements = new Map();
    for (const [name, state] of active) {
      const service = desired.get(name);
      if (service && state.signature === JSON.stringify([service.command, service.modDir, next.path, next.root])) continue;
      active.delete(name);
      const done = stopState(state);
      pendingStops.add(done);
      done.finally(() => pendingStops.delete(done));
      stopping.push(done);
      if (service) replacements.set(name, done);
    }
    for (const [name, service] of desired) {
      if (active.has(name)) continue;
      const state = { signature: JSON.stringify([service.command, service.modDir, next.path, next.root]),
        kind: service.kind, delay: 10_000, child: null, restartTimer: null, stopping: false, dispose: null };
      active.set(name, state);
      if (replacements.has(name)) {
        stopping.push(replacements.get(name).then(() => { if (active.get(name) === state) start(service, state); }));
      } else start(service, state);
    }
    return Promise.all(stopping);
  }

  reconcile();
  return { reconcile, stop: async () => {
    stopped = true;
    await Promise.all([...active.values()].map(stopState).concat([...pendingStops]));
    active.clear();
  } };
}
