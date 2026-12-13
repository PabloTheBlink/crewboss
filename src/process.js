import fs from 'node:fs';

import { TimeoutError } from './errors.js';

export const DEFAULT_STOP_GRACE_MS = 3_000;
const STOP_POLL_MS = 50;
const VERIFY_AFTER_SIGKILL_MS = 500;

const defaultKill = process.kill.bind(process);

function parseProcState(stat) {
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return null;
  const rest = stat.slice(closeParen + 1).trim();
  return rest ? rest[0] : null;
}

/**
 * Wait for a spawned child to close and resolve with its exit code.
 * The child is spawned with `detached: true`: on timeout expiry its whole
 * process group is killed and the promise rejects with TimeoutError.
 */
export function waitForExit(child, { timeoutSeconds = null, kill = defaultKill } = {}) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let timer = null;
    if (timeoutSeconds != null) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, kill);
      }, timeoutSeconds * 1000);
    }
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new TimeoutError(`process timed out after ${timeoutSeconds}s`));
      else resolve(code ?? 1);
    });
  });
}

/** True if a single process `pid` exists (and is not a zombie on Linux). */
export function pidAlive(pid, kill = defaultKill) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    kill(pid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code === 'EPERM') return true;
    throw err;
  }
  if (process.platform === 'linux' && kill === defaultKill) {
    try {
      const state = parseProcState(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (state === 'Z' || state === 'X') return false;
    } catch (err) {
      if (err.code === 'ESRCH' || err.code === 'ENOENT') return false;
    }
  }
  return true;
}

/** True if any process in process group `pgid` is still alive. */
export function groupAlive(pgid, kill = defaultKill) {
  if (!Number.isSafeInteger(pgid) || pgid < 1) return false;
  try {
    kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code === 'EPERM') return true;
    throw err;
  }
}

/** Send a signal to a single process; returns false if it is already gone (ESRCH). */
export function signalProcess(pid, signal, kill = defaultKill) {
  try {
    kill(pid, signal);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

/** Send a signal to a whole process group; returns false if the group is already gone (ESRCH). */
export function signalGroup(pid, signal, kill = defaultKill) {
  try {
    kill(-pid, signal);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
}

/** SIGKILL a whole process group; ignore it if it is already gone. */
export function killGroup(pid, kill = defaultKill) {
  signalGroup(pid, 'SIGKILL', kill);
}

/** Poll `isAlive(id)` up to `maxMs` until it returns false. */
export async function waitUntilGone(id, isAlive, maxMs, pollMs = STOP_POLL_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  if (!isAlive(id)) return true;
  let elapsed = 0;
  while (elapsed < maxMs) {
    const step = Math.min(pollMs, maxMs - elapsed);
    await sleep(step);
    elapsed += step;
    if (!isAlive(id)) return true;
  }
  return !isAlive(id);
}

async function escalateSignals(targetId, {
  send,
  checkAlive,
  sequence = ['SIGINT', 'SIGTERM', 'SIGKILL'],
  graceMs = DEFAULT_STOP_GRACE_MS,
  killGraceMs = graceMs,
  verifyMs = Math.min(VERIFY_AFTER_SIGKILL_MS, graceMs),
  pollMs = STOP_POLL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const signals = [];
  for (let i = 0; i < sequence.length; i += 1) {
    const sig = sequence[i];
    if (!send(targetId, sig)) {
      return { signals, stopped: true, existed: i > 0 };
    }
    signals.push(sig);
    const waitMs = sig === 'SIGINT' ? graceMs
      : sig === 'SIGTERM' ? killGraceMs
        : verifyMs;
    if (await waitUntilGone(targetId, checkAlive, waitMs, pollMs, sleep)) {
      return { signals, stopped: true, existed: true };
    }
  }
  return { signals, stopped: !checkAlive(targetId), existed: true };
}

/**
 * Stop a process group cleanly with escalation:
 * SIGINT to `-pgid`, wait `graceMs`, SIGTERM to `-pgid`, wait `killGraceMs`,
 * then SIGKILL to `-pgid` as a last resort and verify the group is gone.
 * Returns `{ signals, stopped, existed }`.
 */
export async function stopProcessGroup(pgid, {
  kill = defaultKill,
  isAlive = undefined,
  graceMs = DEFAULT_STOP_GRACE_MS,
  killGraceMs = graceMs,
  verifyMs = Math.min(VERIFY_AFTER_SIGKILL_MS, graceMs),
  pollMs = STOP_POLL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!Number.isSafeInteger(pgid) || pgid < 1) {
    return { signals: [], stopped: true, existed: false };
  }
  const checkAlive = isAlive ?? ((p) => groupAlive(p, kill));
  return escalateSignals(pgid, {
    send: (id, sig) => signalGroup(id, sig, kill),
    checkAlive,
    sequence: ['SIGINT', 'SIGTERM', 'SIGKILL'],
    graceMs,
    killGraceMs,
    verifyMs,
    pollMs,
    sleep,
  });
}

/**
 * Stop a single process by positive PID (never a process group, so an enclosing
 * shell's process group is never signalled). Returns `{ signals, stopped, existed }`.
 */
export async function stopProcess(pid, {
  kill = defaultKill,
  isAlive = undefined,
  sequence = ['SIGTERM', 'SIGKILL'],
  graceMs = DEFAULT_STOP_GRACE_MS,
  killGraceMs = graceMs,
  verifyMs = Math.min(VERIFY_AFTER_SIGKILL_MS, graceMs),
  pollMs = STOP_POLL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) {
    return { signals: [], stopped: true, existed: false };
  }
  const checkAlive = isAlive ?? ((p) => pidAlive(p, kill));
  return escalateSignals(pid, {
    send: (id, sig) => signalProcess(id, sig, kill),
    checkAlive,
    sequence,
    graceMs,
    killGraceMs,
    verifyMs,
    pollMs,
    sleep,
  });
}
