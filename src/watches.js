/** Cheap shell signals owned by teams. Watches never launch agents directly. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { waitForExit } from './process.js';

const MAX_OUTPUT = 20_000;
const MAX_DIFF = 1500;

export function validateWatch(input, { partial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('watch fields are required');
  const result = {};
  for (const field of ['name', 'command']) {
    if (input[field] === undefined && partial) continue;
    if (typeof input[field] !== 'string' || !input[field].trim()) throw new Error(`${field} must be nonempty text`);
    result[field] = input[field].trim();
  }
  if (input.every_minutes !== undefined) {
    if (!Number.isInteger(input.every_minutes) || input.every_minutes < 5 || input.every_minutes > 1440) {
      throw new Error('every_minutes must be from 5 to 1440');
    }
    result.every_minutes = input.every_minutes;
  }
  if (input.status !== undefined) {
    if (!partial || !['active', 'paused'].includes(input.status)) throw new Error('status must be active or paused');
    result.status = input.status;
  }
  if (input.metric !== undefined) {
    if (typeof input.metric !== 'boolean') throw new Error('metric must be a boolean');
    result.metric = input.metric;
  }
  if (partial && !Object.keys(result).length) throw new Error('watch update needs a field');
  return result;
}

function appendCapped(current, chunk) {
  return current.length >= MAX_OUTPUT ? current : (current + chunk).slice(0, MAX_OUTPUT);
}

export async function collectWatch(command, { cwd, env = process.env, spawnProcess = spawn, timeoutSeconds = 60, kill } = {}) {
  const child = spawnProcess('/bin/sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { output = appendCapped(output, chunk); });
  child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk); });
  const code = await waitForExit(child, { timeoutSeconds, kill });
  if (code !== 0) throw new Error(`exit ${code}${stderr ? `: ${stderr.slice(-500)}` : ''}`);
  return output;
}

export function watchDiff(before, after) {
  const oldLines = (before ?? '').split('\n');
  const newLines = after.split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let oldEnd = oldLines.length; let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  const lines = [
    ...oldLines.slice(start, oldEnd).map((line) => `- ${line}`),
    ...newLines.slice(start, newEnd).map((line) => `+ ${line}`),
  ];
  const compact = lines.join('\n') || '(output changed)';
  return compact.length > MAX_DIFF ? `${compact.slice(0, MAX_DIFF - 1)}…` : compact;
}

export async function runWatch(config, db, watch, { now = new Date(), wake = true, stderr = process.stderr, ...options } = {}) {
  const at = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  try {
    const output = await collectWatch(watch.command, { cwd: config.root, ...options });
    const hash = createHash('sha256').update(output).digest('hex');
    const changed = watch.last_hash !== null && hash !== watch.last_hash;
    const updated = db.recordWatchRun(watch.id, { output, hash, changed }, at);
    if (changed && wake) {
      if (db.getTeam(watch.team_id)) {
        db.deliver('team', watch.team_id, { direction: 'in', kind: 'wake', text: `watch ${watch.name} changed:\n${watchDiff(watch.last_output, output)}`, at });
      }
    }
    return { watch: updated, output, changed };
  } catch (err) {
    const error = String(err.message).slice(0, 1000);
    const updated = db.recordWatchRun(watch.id, { error }, at);
    stderr.write(`watch ${watch.id} (${watch.name}): ${error}\n`);
    if (wake && updated.error_count >= 3 && !updated.failure_notified) {
      if (db.getTeam(watch.team_id)) {
        db.deliver('team', watch.team_id, { direction: 'in', kind: 'wake', text: `watch ${watch.name} failing: ${error}`, at });
        db.markWatchFailureNotified(watch.id);
      }
    }
    return { watch: updated, error };
  }
}
