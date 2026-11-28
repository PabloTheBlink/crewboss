/** Run a routine's trusted `collect` shell command, killing its process group on timeout. */
import { spawn as nodeSpawn } from 'node:child_process';

import { TimeoutError } from './errors.js';
import { waitForExit } from './process.js';

const STDERR_TAIL = 2000;

/** Resolve with the collector's stdout, annotated when it times out or exits non-zero. */
export async function collectData(command, timeoutSeconds, { cwd, env = process.env, spawn = nodeSpawn, kill } = {}) {
  const child = spawn('/bin/sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const code = await waitForExit(child, { timeoutSeconds, kill });
    if (code) stdout += `\nCollector exit ${code}: ${stderr.slice(-STDERR_TAIL)}\n`;
    return stdout;
  } catch (err) {
    if (err instanceof TimeoutError) return `${stdout}\nCollector timed out. Evidence is incomplete.\n`;
    throw err;
  }
}
