/** Per-routine lock: a file created exclusively ('wx') holding the owner's PID. */
import fs from 'node:fs';
import path from 'node:path';

const CREWBOSS_ARGV = /(^|[\\/])crewboss(\.[cm]?js)?$/i;

function parseProcState(stat) {
  const closeParen = stat.lastIndexOf(')');
  if (closeParen === -1) return null;
  const rest = stat.slice(closeParen + 1).trim();
  return rest ? rest[0] : null;
}

function isCrewbossCommand(cmdline) {
  if (!cmdline) return false;
  return cmdline.split('\0').some((arg) => arg && CREWBOSS_ARGV.test(arg));
}

function procMounted(readFile, selfPid) {
  try {
    readFile(`/proc/${selfPid}/stat`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * True if a crewboss process owned by the current user is alive at this PID.
 * EPERM (another user's process, e.g. root's PID 1/2 when a PID came from a namespace)
 * counts as dead. On Linux, `/proc` also rejects zombies, kernel threads, and
 * unrelated same-user processes that happen to hold the same PID.
 */
export function processAlive(pid, {
  kill = process.kill.bind(process),
  readFile = fs.readFileSync,
  platform = process.platform,
  selfPid = process.pid,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
  } catch {
    return false;
  }
  if (pid === selfPid || platform !== 'linux') return true;
  try {
    const state = parseProcState(readFile(`/proc/${pid}/stat`, 'utf8'));
    if (state === 'Z' || state === 'X') return false;
  } catch (err) {
    if (err.code === 'ESRCH' || (err.code === 'ENOENT' && procMounted(readFile, selfPid))) return false;
  }
  try {
    const cmdline = readFile(`/proc/${pid}/cmdline`, 'utf8');
    return isCrewbossCommand(cmdline);
  } catch (err) {
    if (err.code === 'ESRCH' || (err.code === 'ENOENT' && procMounted(readFile, selfPid))) return false;
    return true;
  }
}

function readOwner(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** True if the lock exists and is held by a live process (an empty lock counts as held). */
export function isLockHeld(file, { isAlive = processAlive } = {}) {
  const owner = readOwner(file);
  if (owner === null) return false;
  if (owner === '') return true;
  const pid = Number(owner);
  return Number.isInteger(pid) && pid > 0 && isAlive(pid);
}

/**
 * Try to take the lock. Returns a release function, or null if another live
 * process holds it. A lock whose PID no longer exists is removed and retried once.
 * An empty lock file is treated as held: its owner may be about to write its PID.
 */
export function acquireLock(file, { pid = process.pid, isAlive = processAlive } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, `${pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        if (readOwner(file) === String(pid)) fs.rmSync(file, { force: true });
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const owner = readOwner(file);
    if (owner === null) continue; // released in between: retry
    if (owner === '') return null;
    const ownerPid = Number(owner);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && isAlive(ownerPid)) return null;
    fs.rmSync(file, { force: true }); // stale: its process is gone
  }
  return null;
}
