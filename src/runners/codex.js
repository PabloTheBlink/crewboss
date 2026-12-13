/**
 * Runner for the Codex CLI (`codex exec`).
 *
 * Assumed CLI version: codex-cli 0.157.0.
 * Relied-on flags:
 * - `codex exec -C <dir> -s <workspace-write|read-only> -m <model> -c features.apps=false --json -o <file> <prompt>`:
 *   starts a new non-interactive session, writing the final answer to `-o` and emitting JSONL events to stdout;
 * - `codex exec -C <dir> -s <sandbox> [--add-dir <dir>] resume -m <model> -c features.apps=false --json -o <file> <session_id> <prompt>`:
 *   resumes a previous session by UUID;
 * - JSONL output fields: `thread.started` (`thread_id`), `session.created` / `session_meta` (`session_id` / `payload.id`),
 *   `token_count` events (`info.total_token_usage`), and `turn.completed` (`usage`).
 */
import path from 'node:path';

/** Codex writes the answer itself with -o; stdout (JSONL events) and stderr go to agent.log. */
export const ANSWER_ON_STDOUT = false;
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

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Build a `codex exec` command for a new session. */
export function buildStartCommand(candidate, prompt, { runDir, workDir, storeDir, mode } = {}) {
  const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', sandbox, '-m', candidate.model, '-c', 'features.apps=false'];
  if (mode === 'write' && candidate.network === true) cmd.push('-c', 'sandbox_workspace_write.network_access=true');
  if (mode === 'write' && storeDir) cmd.push('--add-dir', storeDir);
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '--json', '-o', path.join(runDir, 'answer.md'), prompt];
}

/** Build a `codex exec ... resume <id> <prompt>` command to continue an existing session. */
export function buildResumeCommand(candidate, prompt, { runDir, workDir, storeDir, mode, session = null } = {}) {
  if (!session?.id) throw new Error('codex resume requires session.id');
  const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', sandbox];
  if (mode === 'write' && storeDir) cmd.push('--add-dir', storeDir);
  cmd.push('resume', '-m', candidate.model, '-c', 'features.apps=false');
  if (mode === 'write' && candidate.network === true) cmd.push('-c', 'sandbox_workspace_write.network_access=true');
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '--json', '-o', path.join(runDir, 'answer.md'), session.id, prompt];
}

export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

const SESSION_LINE_RE = /\bsession(?:\s+id|_id)\s*[:=]\s*([A-Za-z0-9_-]+)/i;
const SESSION_FILE_RE = /rollout-[^\s/]+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl\b/i;

/** Extract a session/thread ID from one streamed stdout line, if present. */
export function extractSessionIdFromLine(line) {
  const trimmed = String(line ?? '').trim();
  if (trimmed.startsWith('{')) {
    try {
      const ev = JSON.parse(trimmed);
      if (typeof ev?.thread_id === 'string' && ev.thread_id.trim()) return ev.thread_id.trim();
      if (typeof ev?.session_id === 'string' && ev.session_id.trim()) return ev.session_id.trim();
      if (ev?.type === 'session_meta' && typeof ev?.payload?.id === 'string' && ev.payload.id.trim()) {
        return ev.payload.id.trim();
      }
      if (typeof ev?.session_file === 'string') {
        const match = SESSION_FILE_RE.exec(ev.session_file);
        if (match) return match[1];
      }
    } catch { /* fall through to regex */ }
  }
  const fileMatch = SESSION_FILE_RE.exec(trimmed);
  if (fileMatch) return fileMatch[1];
  const textMatch = SESSION_LINE_RE.exec(trimmed);
  return textMatch ? textMatch[1] : null;
}

function extractUsageFields(u) {
  if (!u || typeof u !== 'object') return null;
  const rawInput = nonNegNum(u.input_tokens);
  const outputTokens = nonNegNum(u.output_tokens);
  const cachedTokens = nonNegNum(u.cached_input_tokens) ?? nonNegNum(u.cached_tokens);
  // Codex (OpenAI Responses API) reports input_tokens inclusive of cached_input_tokens.
  // Normalize to unified semantics: cached_tokens = cache reads only, input_tokens = non-cached input.
  const inputTokens = rawInput !== null
    ? (cachedTokens !== null ? Math.max(0, rawInput - cachedTokens) : rawInput)
    : null;
  if (inputTokens === null && outputTokens === null && cachedTokens === null) return null;
  return { inputTokens, outputTokens, cachedTokens };
}

/**
 * Parse Codex JSONL stdout (and optional logText) for session ID, token usage, and model.
 * Supports both `token_count` events (cumulative `total_token_usage`) and `turn.completed` `usage`.
 * Cost is never reported by codex CLI (always null here; computed from config prices if configured).
 */
export function parseOutput(stdoutText = '', { logText = '' } = {}) {
  const raw = String(stdoutText ?? '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let sessionId = null;
  let actualModel = null;
  let cumulativeUsage = null;
  let turnInput = null;
  let turnOutput = null;
  let turnCached = null;

  for (const line of lines) {
    if (!sessionId) {
      const fromLine = extractSessionIdFromLine(line);
      if (fromLine) sessionId = fromLine;
    }
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;

    if (typeof ev.thread_id === 'string' && ev.thread_id.trim()) sessionId = ev.thread_id.trim();
    else if (typeof ev.session_id === 'string' && ev.session_id.trim()) sessionId = ev.session_id.trim();
    else if (ev.type === 'session_meta' && typeof ev.payload?.id === 'string' && ev.payload.id.trim()) {
      sessionId = ev.payload.id.trim();
    }

    const model = ev.model ?? ev.payload?.model ?? ev.info?.model;
    if (typeof model === 'string' && model.trim()) actualModel = model.trim();

    // Token count events (top-level or wrapped in event_msg payload) report cumulative totals.
    const tokenPayload = ev.type === 'token_count'
      ? ev
      : ev.type === 'event_msg' && ev.payload?.type === 'token_count'
        ? ev.payload
        : null;
    if (tokenPayload) {
      const total = extractUsageFields(tokenPayload.info?.total_token_usage)
        ?? extractUsageFields(tokenPayload.total_token_usage)
        ?? extractUsageFields(tokenPayload.usage);
      if (total) cumulativeUsage = total;
      continue;
    }

    // `codex exec --json` also emits per-turn `turn.completed` with `usage`.
    if (ev.type === 'turn.completed' && ev.usage) {
      const u = extractUsageFields(ev.usage);
      if (u) {
        if (u.inputTokens !== null) turnInput = (turnInput ?? 0) + u.inputTokens;
        if (u.outputTokens !== null) turnOutput = (turnOutput ?? 0) + u.outputTokens;
        if (u.cachedTokens !== null) turnCached = (turnCached ?? 0) + u.cachedTokens;
      }
    }
  }

  if (!sessionId && logText) {
    for (const line of String(logText).split(/\r?\n/)) {
      const found = extractSessionIdFromLine(line);
      if (found) {
        sessionId = found;
        break;
      }
    }
  }

  const usage = cumulativeUsage ?? (
    turnInput !== null || turnOutput !== null || turnCached !== null
      ? { inputTokens: turnInput, outputTokens: turnOutput, cachedTokens: turnCached }
      : null
  );

  return {
    answer: null,
    sessionId,
    usage,
    costUsd: null,
    actualModel,
  };
}

export function warnings() {
  return [];
}

/** Read mode keeps the agent from writing the store; write mode explicitly grants store access. */
export function communicationNote(mode) {
  return mode === 'write'
    ? null
    : 'note: the codex read-only sandbox blocks `crewboss notify` / `crewboss inbox` (they write the crewboss store); the agent cannot talk to whoever launched it';
}
