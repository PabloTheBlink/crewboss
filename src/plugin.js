/**
 * Executable plugins: run without a shell in the root, send one JSON on stdin,
 * read one JSON from stdout. Non-zero exit, timeout or invalid JSON raise PluginError
 * carrying the tail of stderr.
 */
import { spawn as nodeSpawn } from 'node:child_process';

import { PluginError, TimeoutError } from './errors.js';
import { waitForExit } from './process.js';

const STDERR_TAIL = 2000;

function stderrTail(stderr) {
  const text = stderr.trim();
  return text ? `; stderr: ${text.slice(-STDERR_TAIL)}` : '';
}

export async function runPlugin(command, input, { cwd, timeoutSeconds = 60, spawn = nodeSpawn, kill } = {}) {
  const label = command.join(' ');
  const child = spawn(command[0], command.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {}); // the plugin may exit without reading its input
  child.stdin.end(`${JSON.stringify(input)}\n`);

  let code;
  try {
    code = await waitForExit(child, { timeoutSeconds, kill });
  } catch (err) {
    if (err instanceof TimeoutError) throw new PluginError(`plugin '${label}' timed out after ${timeoutSeconds}s${stderrTail(stderr)}`);
    throw new PluginError(`plugin '${label}' failed to start: ${err.message}`);
  }
  if (code !== 0) throw new PluginError(`plugin '${label}' exited ${code}${stderrTail(stderr)}`);
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new PluginError(`plugin '${label}' returned invalid JSON: ${err.message}${stderrTail(stderr)}`);
  }
}
