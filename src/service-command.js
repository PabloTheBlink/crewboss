/** Resolve the executable of a mod service using the PATH stored in its unit. */
import fs from 'node:fs';
import path from 'node:path';

export function serviceCommand(routine, { env, nodeCommand }) {
  const [command, ...args] = routine.command;
  if (command === 'node') return [...nodeCommand, ...args];
  if (command.includes('/')) return routine.command;

  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return [candidate, ...args];
    } catch { /* Try the next PATH directory. */ }
  }
  const name = routine.name.replace(/^service-/, '');
  throw new Error(`service '${name}': executable '${command}' not found in PATH`);
}
