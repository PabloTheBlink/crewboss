import { TimeoutError } from './errors.js';

/**
 * Wait for a spawned child to close and resolve with its exit code.
 * With a timeout the child must have been spawned with `detached: true`: on expiry
 * its whole process group is killed and the promise rejects with TimeoutError.
 */
export function waitForExit(child, { timeoutSeconds = null, kill = process.kill.bind(process) } = {}) {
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

/** SIGKILL a whole process group; ignore it if it is already gone. */
export function killGroup(pid, kill = process.kill.bind(process)) {
  try {
    kill(-pid, 'SIGKILL');
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
  }
}
