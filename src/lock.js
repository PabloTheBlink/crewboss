/** Per-routine lock: a file created exclusively ('wx') holding the owner's PID. */
import fs from 'node:fs';
import path from 'node:path';

/** True if a process with this PID exists (EPERM means it exists but is not ours). */
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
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
