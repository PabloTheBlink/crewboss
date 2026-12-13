/**
 * Runner for the `agy` CLI. The working directory is the process cwd.
 *
 * Assumed CLI version: agy 1.5.30.
 * Relied-on flags:
 * - `--model <model>`, `--effort <effort>` (optional);
 * - `--output-format stream-json`: streams NDJSON events live in print mode (`-p` / `-p=<prompt>`);
 * - `--resume <id>` (alias for `--conversation`): resumes a previous conversation by ID;
 * - `--sandbox --settings <JSON>` (read mode) / `--dangerously-skip-permissions` (write mode);
 * - NDJSON events:
 *   - `{"event":"init","conversation_id":"...","init":{"model":"..."}}`
 *   - `{"event":"step_update","step_update":{"conversation_id","step_index","state","step_type","text_delta"?,"usage"?}}`
 *   - `{"event":"result","result":{"conversation_id","status":"SUCCESS"|...,"response":"...","usage":{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens}}}`
 */

export const ANSWER_ON_STDOUT = true;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = false;

export const CAPABILITIES = Object.freeze({
  resume: true,
  steer: true,
  usage: true,
  cost: false,
  clientSessionId: false,
});

// The terminal sandbox enforces read-only access. The wildcard is needed for
// real command forms such as options and pipelines.
const READ_SETTINGS = JSON.stringify({ permissions: { allow: ['command(*)'] } });

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Build an `agy` command that starts a new conversation. */
export function buildStartCommand(candidate, prompt, { mode } = {}) {
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  if (mode === 'write') {
    return ['agy', '--model', candidate.model, '--output-format', 'stream-json', ...effort,
      '--dangerously-skip-permissions', `-p=${prompt}`];
  }
  return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox',
    '--settings', READ_SETTINGS, '--output-format', 'stream-json', ...effort];
}

/** Build an `agy` command that resumes an existing conversation via `--resume <id>`. */
export function buildResumeCommand(candidate, prompt, { mode, session = null } = {}) {
  if (!session?.id) throw new Error('agy resume requires session.id');
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  if (mode === 'write') {
    return ['agy', '--model', candidate.model, '--output-format', 'stream-json', ...effort,
      '--resume', session.id, '--dangerously-skip-permissions', `-p=${prompt}`];
  }
  return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox',
    '--settings', READ_SETTINGS, '--output-format', 'stream-json', ...effort,
    '--resume', session.id];
}

export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

/** Extract a conversation ID from a single streamed stdout JSON line, if present. */
export function extractSessionIdFromLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const ev = JSON.parse(trimmed);
    return nonEmptyString(ev?.conversation_id)
      ?? nonEmptyString(ev?.step_update?.conversation_id)
      ?? nonEmptyString(ev?.result?.conversation_id);
  } catch {
    return null;
  }
}

function parseUsageObject(u) {
  if (!u || typeof u !== 'object') return null;
  // agy reports input_tokens as non-cached input and cache_read_tokens as cache reads only,
  // already matching crewboss's unified token semantics.
  const inputTokens = nonNegNum(u.input_tokens);
  const rawOutput = nonNegNum(u.output_tokens);
  const thinkingTokens = nonNegNum(u.thinking_tokens);
  // agy reports reasoning/thinking tokens separately from output_tokens (and excludes them from
  // total_tokens); include thinking_tokens in outputTokens because providers bill thinking tokens
  // at output-token rates and crewboss tracks total billed output tokens.
  const outputTokens = (rawOutput !== null || thinkingTokens !== null)
    ? (rawOutput ?? 0) + (thinkingTokens ?? 0)
    : null;
  const cachedTokens = nonNegNum(u.cache_read_tokens);
  if (inputTokens === null && outputTokens === null && cachedTokens === null) return null;
  return { inputTokens, outputTokens, cachedTokens };
}

/**
 * Parse `agy --output-format stream-json` NDJSON output.
 * Non-JSON lines (such as crewboss notes in agent.log) are skipped; falls back to plain text
 * when stdout contains no recognized agy JSON events.
 */
export function parseOutput(stdoutText = '') {
  const raw = String(stdoutText ?? '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let recognizedJson = false;
  let sessionId = null;
  let resultText = null;
  let resultFailed = false;
  let usage = null;
  let actualModel = null;
  const agentResponses = new Map();
  let lastAgentStepKey = null;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    const isAgyEvent = ev.event === 'init'
      || ev.event === 'step_update'
      || ev.event === 'result'
      || (typeof ev.event === 'string' && typeof ev.conversation_id === 'string');
    if (!isAgyEvent) continue;
    recognizedJson = true;

    const sid = nonEmptyString(ev.conversation_id)
      ?? nonEmptyString(ev.step_update?.conversation_id)
      ?? nonEmptyString(ev.result?.conversation_id);
    if (sid) sessionId = sid;

    if (ev.event === 'init') {
      const model = nonEmptyString(ev.init?.model);
      if (model) actualModel = model;
    } else if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
      const su = ev.step_update;
      if (su.step_type === 'agent_response') {
        const key = su.step_index ?? '__default__';
        if (!agentResponses.has(key)) agentResponses.set(key, '');
        if (typeof su.text_delta === 'string') {
          agentResponses.set(key, agentResponses.get(key) + su.text_delta);
        }
        lastAgentStepKey = key;
      }
    } else if (ev.event === 'result' && ev.result && typeof ev.result === 'object') {
      const r = ev.result;
      if (typeof r.response === 'string') resultText = r.response;
      resultFailed = r.status !== 'SUCCESS';
      const parsedUsage = parseUsageObject(r.usage);
      if (parsedUsage) usage = parsedUsage;
    }
  }

  if (!recognizedJson) {
    return { answer: raw, sessionId: null, usage: null, costUsd: null, actualModel: null, failed: false };
  }
  const lastAgentResponseText = lastAgentStepKey !== null ? agentResponses.get(lastAgentStepKey) : null;
  return {
    answer: resultText ?? lastAgentResponseText ?? '',
    sessionId,
    usage,
    costUsd: null,
    actualModel,
    failed: resultFailed,
  };
}

export function warnings() {
  return [];
}

/** Write mode skips permissions; read-mode sandbox can block commands that write the store. */
export function communicationNote(mode) {
  return mode === 'write'
    ? null
    : 'note: the agy read-mode sandbox may block `crewboss notify` because it writes the store; if it fails, say so in the answer';
}
