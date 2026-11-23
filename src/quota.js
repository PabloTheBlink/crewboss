/** Optional quota plugin: decides whether a candidate must be skipped. */
import { PluginError } from './errors.js';
import { runPlugin } from './plugin.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Build `check(candidate) -> Promise<string | null>` from the `quota` config, or null
 * when there is no plugin. A returned string is the reason to skip the candidate.
 */
export function makeQuotaChecker(quota, root, { spawn, kill } = {}) {
  if (!quota) return null;
  return async (candidate) => {
    const response = await runPlugin(quota.command, { candidate }, {
      cwd: root, timeoutSeconds: quota.timeout_seconds, spawn, kill,
    });
    if (!isObject(response) || !('skip' in response)
        || (response.skip !== null && typeof response.skip !== 'string')) {
      throw new PluginError('quota plugin must return {"skip": null} or {"skip": "reason"}');
    }
    return response.skip || null;
  };
}

/** Run a quota check, turning a plugin failure into a skip reason. */
export async function quotaReason(check, candidate) {
  if (!check) return null;
  try {
    const reason = await check(candidate);
    return reason ? `quota limit exceeded: ${reason}` : null;
  } catch (err) {
    return `quota check failed: ${err.message}`;
  }
}
