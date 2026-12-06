/** Validate the final JSON block of a round answer. */
export const JSON_BLOCK_RE = /```json\s*([\s\S]*?)\s*```/gi;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim() !== '';
const severities = ['critical', 'high', 'medium', 'low'];

export function validateFinding(value, { duty = false } = {}) {
  if (duty && text(value)) return { severity: 'low', title: value, evidence: '', proposal: '' };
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

export function parseReport(answer, { kind = 'routine', memoryScopes = [], now = new Date() } = {}) {
  const blocks = [...answer.matchAll(JSON_BLOCK_RE)];
  if (!blocks.length) throw new Error('missing fenced JSON report');
  let raw;
  try { raw = JSON.parse(blocks.at(-1)[1]); } catch (err) { throw new Error(`malformed JSON report: ${err.message}`); }
  const isTeam = kind === 'team';
  const isMember = kind === 'member';
  const round = kind === 'duty' || isTeam || isMember;
  const status = raw?.status ?? (isTeam || isMember ? 'active' : undefined);
  if (!isObject(raw) || !(round ? ['active', 'done'] : ['ok', 'issues']).includes(status)) {
    throw new Error(round ? `${kind} report needs status active|done` : 'report needs status ok|issues');
  }
  if (!text(raw.summary)) throw new Error('report needs a nonempty summary');
  if (!round && !Array.isArray(raw.findings)) throw new Error('report needs findings array');
  const warnings = [];
  const findings = validList(raw.findings === undefined ? [] : raw.findings,
    (entry) => validateFinding(entry, { duty: round }), 'findings', warnings);
  if (round) {
    if (raw.messages !== undefined && (!Array.isArray(raw.messages) || !raw.messages.every(text))) throw new Error(`${kind} report needs messages array`);
    if (raw.question !== undefined && !text(raw.question)) throw new Error(`${kind} report question must not be empty`);
    if (raw.question && status === 'done') throw new Error(`${kind} cannot be done while asking a question`);
    const actions = validList(raw.actions, (entry) => text(entry) ? entry : null, 'actions', warnings);
    const memory = validList(raw.memory, (entry) => text(entry) ? entry : null, 'memory entries', warnings);
    const value = raw.next_check_in_minutes;
    let nextCheckAt;
    if (isMember) nextCheckAt = null;
    else if (isTeam && (value === undefined || value === null)) nextCheckAt = new Date(now.getTime() + 180 * 60_000).toISOString();
    else if (!Number.isFinite(value) || value <= 0) {
      warnings.push(isTeam ? 'Invalid next_check_in_minutes; leaving unscheduled.' : 'Invalid or missing next_check_in_minutes; using 24 hours.');
      nextCheckAt = isTeam ? null : new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
    } else nextCheckAt = new Date(now.getTime() + Math.max(15, Math.min(7 * 24 * 60, value)) * 60_000).toISOString();
    const digest = text(raw.digest) ? Array.from(raw.digest.trim()).slice(0, 1200).join('') : undefined;
    return { ...raw, status, findings, actions, memory, digest, nextCheckAt, warning: warnings.join(' ') || null };
  }
  if ('notify' in raw && (!isObject(raw.notify) || typeof raw.notify.send !== 'boolean' || typeof raw.notify.message !== 'string')) {
    throw new Error('notify must contain boolean send and string message');
  }
  const memory = validList(raw.memory, (entry) => isObject(entry) && text(entry.text)
    && memoryScopes.includes(entry.scope) ? entry : null, 'memory entries', warnings);
  return { ...raw, findings, memory, warning: warnings.join(' ') || null };
}
