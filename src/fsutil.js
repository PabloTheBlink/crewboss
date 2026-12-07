import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Find an executable in PATH, like `which`. Returns its absolute path or null. */
export function findBinary(name, env = process.env) {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!isFile(candidate)) continue;
      // mise-generated shims may run `mise use -g` before dispatching. In a
      // read-only sandbox that global activation can fail even when the tool
      // is already installed. Resolve that shim to mise's concrete executable.
      try {
        const source = fs.readFileSync(candidate, 'utf8');
        if (/\bmise\s+(?:use|x|exec)\b/.test(source)) {
          const resolved = execFileSync('mise', ['which', name], {
            env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
          if (resolved && isFile(resolved)) return fs.realpathSync(resolved);
        }
      } catch {
        // Fall through to the PATH entry when mise is unavailable or cannot resolve it.
      }
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}

export function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}
