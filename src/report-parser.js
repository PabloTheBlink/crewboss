/** Validate the final JSON block of a task, team, or member round answer. */
export const JSON_BLOCK_RE = /```json\s*([\s\S]*?)\s*```/gi;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim() !== '';
const severities = ['critical', 'high', 'medium', 'low'];

export function validateFinding(value, { allowString = false } = {}) {
  if (allowString && text(value)) return { severity: 'low', title: value, evidence: '', proposal: '' };
  if (!isObject(value) || !severities.includes(value.severity)
    || !['title', 'evidence', 'proposal'].every((key) => text(value[key]))) return null;
  return value;
}

function validList(value, validate, label, warnings) {
  const entries = Array.isArray(value) ? value : [];
  const kept = entries.map(validate).filter((entry) => entry !== null);
  const dropped = entries.length - kept.length + (value !== undefined && !Array.isArray(value) ? 1 : 0);
  if (dropped) warnings.push(`dropped ${dropped} invalid ${label}`);
  return kept;
}

/**
 * Parse the last fenced ```json block of a round answer.
 * `kind` is `'task'`, `'team'`, or `'member'`.
 * For `'task'`, accepts statuses `ok|issues|active|done`; when `adaptive` is true,
 * computes `nextCheckAt` from `next_check_in_minutes` (default 24h on invalid/missing).
 * `memory` accepts plain strings (stored in `memoryScopes[0]` if provided) and `{scope, text}`
 * objects whose `scope` is in `memoryScopes`.
 */
export function parseReport(answer, {
  kind = 'task', adaptive = false, memoryScopes = [], now = new Date(),
  heartbeatMinutes = 180, defaultNextCheckMinutes = 1440,
} = {}) {
  const blocks = [...answer.matchAll(JSON_BLOCK_RE)];
  let source;
  if (blocks.length) {
    source = blocks.at(-1)[1];
  } else {
    const trimmed = answer.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      source = trimmed;
    } else if (kind === 'member' && text(answer)) {
      return {
        status: 'issues', summary: Array.from(answer.trim()).slice(0, 600).join(''),
        findings: [], actions: [], memory: [], messages: [], nextCheckAt: null,
        warning: 'no JSON report; prose answer kept as summary',
      };
    } else {
      throw new Error('missing fenced JSON report');
    }
  }
  let raw;
  try { raw = JSON.parse(source); } catch (err) {
    throw new Error(`malformed JSON report: ${err.message}`);
  }
  if (!isObject(raw)) throw new Error(`${kind} report must be a JSON object`);

  const isTeam = kind === 'team';
  const isMember = kind === 'member';
  const isTask = kind === 'task';
  const allowedStatuses = isTask ? ['ok', 'issues', 'active', 'done']
    : isMember ? ['active', 'done', 'issues'] : ['active', 'done'];
  let status = raw.status ?? (isTeam || isMember ? 'active' : undefined);
  if (!allowedStatuses.includes(status)) {
    throw new Error(`${kind} report needs status ${allowedStatuses.join('|')}`);
  }
  if (!text(raw.summary)) throw new Error('report needs a nonempty summary');
  const tolerantFindings = !isTask || adaptive || status === 'active' || status === 'done';
  if (!tolerantFindings && raw.findings !== undefined && !Array.isArray(raw.findings)) throw new Error('report needs findings array');
  if (raw.messages !== undefined && (!Array.isArray(raw.messages) || !raw.messages.every(text))) {
    throw new Error(`${kind} report needs messages array`);
  }
  // Models often echo the template's `"question": ""` when they have nothing to ask;
  // treat it as no question instead of failing the whole round.
  if (raw.question !== undefined && !text(raw.question)) delete raw.question;
  const warnings = [];
  if (raw.question && status === 'done') {
    status = 'active';
    warnings.push(`${kind} reported done while asking a question; keeping work open`);
  }
  if ('notify' in raw && (!isObject(raw.notify) || typeof raw.notify.send !== 'boolean' || typeof raw.notify.message !== 'string')) {
    throw new Error('notify must contain boolean send and string message');
  }
  if (raw.role_proposal !== undefined && (!isObject(raw.role_proposal) || !text(raw.role_proposal.text))) {
    throw new Error(`${kind} report role_proposal needs nonempty text`);
  }

  const findings = validList(raw.findings === undefined ? [] : raw.findings,
    (entry) => validateFinding(entry, { allowString: tolerantFindings }),
    'findings', warnings);
  const actions = validList(raw.actions, (entry) => (text(entry) ? entry : null), 'actions', warnings);
  const memory = validList(raw.memory, (entry) => {
    if (text(entry)) return memoryScopes.length ? { scope: memoryScopes[0], text: entry } : entry;
    if (isObject(entry) && text(entry.text) && memoryScopes.includes(entry.scope)) return entry;
    return null;
  }, 'memory entries', warnings);

  const value = raw.next_check_in_minutes;
  let nextCheckAt = null;
  if (isMember) {
    nextCheckAt = null;
  } else if (isTeam) {
    if (value === undefined || value === null) nextCheckAt = new Date(now.getTime() + heartbeatMinutes * 60_000).toISOString();
    else if (!Number.isFinite(value) || value <= 0) {
      warnings.push('Invalid next_check_in_minutes; leaving unscheduled.');
      nextCheckAt = null;
    } else {
      nextCheckAt = new Date(now.getTime() + Math.max(15, Math.min(7 * 24 * 60, value)) * 60_000).toISOString();
    }
  } else if (adaptive) {
    if (!Number.isFinite(value) || value <= 0) {
      warnings.push(`Invalid or missing next_check_in_minutes; using ${Math.round(defaultNextCheckMinutes / 60)} hours.`);
      nextCheckAt = new Date(now.getTime() + defaultNextCheckMinutes * 60_000).toISOString();
    } else {
      nextCheckAt = new Date(now.getTime() + Math.max(15, Math.min(7 * 24 * 60, value)) * 60_000).toISOString();
    }
  }

  const digest = text(raw.digest) ? Array.from(raw.digest.trim()).slice(0, 1200).join('') : undefined;
  return { ...raw, status, findings, actions, memory, digest, nextCheckAt, warning: warnings.join(' ') || null };
}
