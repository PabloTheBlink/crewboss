/** Stable way to start Node from a systemd unit or launchd agent. */
import fs from 'node:fs';
import path from 'node:path';

/** A path segment that looks like a version: `26.10.0`, `v22.1.0`, `node@22`, `22.1`. */
const VERSIONED_SEGMENT = /^(?:v?\d+\.\d+(?:\.\d+)?|[^/]*@\d+(?:\.\d+)*)$/;

export function hasVersionedPath(file) {
  return file.split(/[\\/]/).some((segment) => VERSIONED_SEGMENT.test(segment));
}

/**
 * Words that start Node in a unit, immune to version-manager upgrades.
 *
 * Looks for `node` in the directories of the PATH the unit stores (`env.PATH`, absolute entries only, in order)
 * and takes the first one that is executable, has no version in its path (`26.10.0`, `v22.1.0`, `node@22`) and
 * either resolves to the same file as `execPath` (symlinks such as `/opt/homebrew/bin/node`) or lives in a
 * `shims` directory (mise, asdf: shims pick the version themselves, so they cannot be compared).
 * If none qualifies: `['/usr/bin/env', 'node']`, and Node is found through the stored PATH when the unit runs.
 */
export function stableNodeCommand({ env = process.env, execPath = process.execPath, fsApi = fs } = {}) {
  const real = (file) => { try { return fsApi.realpathSync(file); } catch { return null; } };
  const runnable = (file) => { try { fsApi.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } };
  const current = real(execPath);
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    if (hasVersionedPath(candidate) || !runnable(candidate)) continue;
    const resolved = real(candidate);
    if (resolved === null) continue;
    if (path.basename(dir) === 'shims' || (current !== null && resolved === current)) return [candidate];
  }
  return ['/usr/bin/env', 'node'];
}
