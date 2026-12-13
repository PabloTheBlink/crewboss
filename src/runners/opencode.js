/**
 * Runner for the `opencode` CLI. The working directory is the process cwd: opencode 2.4.5 dropped `--dir`.
 *
 * Assumed CLI version: opencode v2.4.5.
 * Relied-on flags and environment:
 * - `opencode run --standalone --format json -m <model> [--auto | --agent plan] [--session <id>] <prompt> [-f <file>]`:
 *   starts a new session (or creates/continues `--session <id>`), streaming NDJSON events to stdout;
 * - `--session <id>` (when resuming a known session ID) or `--continue` (when continuing the latest session);
 * - `OPENCODE_CONFIG_CONTENT`: JSON object with `permission` rules (`allow`/`deny` per tool and `bash` glob pattern)
 *   natively enforces `allowed_tools` and `disallowed_tools` for built-in tools and `Bash(...)` prefixes.
 * - Approvals: `opencode run` is non-interactive and has no external approval command hook, so `approval`
 *   patterns rely on prompt instructions (`crewboss approval request`) — declared honestly in `CAPABILITIES.approvals`.
 * - JSON output fields: `sessionID` (or `session_id`), `type: "text"` (`part.text`),
 *   `type: "step_finish"` (`part.tokens.{input,output,cache.{read,write}}`, `part.cost`, `part.model`).
 */
import { parseToolPattern } from './patterns.js';

export const ANSWER_ON_STDOUT = true;
/** Natively enforces tool and Bash prefix patterns via OPENCODE_CONFIG_CONTENT permission rules. */
export const SUPPORTS_TOOL_LISTS = true;
export const SUPPORTS_ATTACHMENT = true;

export const CAPABILITIES = Object.freeze({
  resume: true,
  steer: true,
  usage: true,
  cost: true,
  clientSessionId: false,
  toolLists: Object.freeze(['tool', 'bash_prefix']),
  approvals: 'instruction',
});

const TOOL_MAP = Object.freeze({
  Read: 'read',
  Edit: 'edit',
  Write: 'write',
  Glob: 'glob',
  Grep: 'grep',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
  Task: 'task',
  Agent: 'task',
});

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Translate crewboss allowed_tools / disallowed_tools into an OpenCode `permission` config object.
 * Returns `{ permission, unsupported }`. Deny rules always take precedence over allow rules.
 */
export function buildOpenCodePermissions({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  if (!allowedTools.length && !disallowedTools.length) {
    return { permission: null, unsupported: [] };
  }
  const permission = {};
  const unsupported = [];
  const bashRules = {};
  let bashAllAllowed = false;
  let bashAllDenied = false;

  if (allowedTools.length) {
    permission['*'] = 'deny';
    bashRules['*'] = 'deny';
    bashRules['crewboss notify *'] = 'allow';
    bashRules['crewboss inbox *'] = 'allow';
    if (approval.length) bashRules['crewboss approval *'] = 'allow';
    for (const raw of allowedTools) {
      const parsed = parseToolPattern(raw);
      if (parsed.kind === 'bash_all') {
        bashAllAllowed = true;
      } else if (parsed.kind === 'bash_prefix') {
        bashRules[parsed.glob] = 'allow';
      } else if (parsed.kind === 'tool' && !parsed.arg && TOOL_MAP[parsed.tool]) {
        permission[TOOL_MAP[parsed.tool]] = 'allow';
      } else {
        unsupported.push(`allowed_tools entry '${raw}'`);
      }
    }
    if (bashAllAllowed) bashRules['*'] = 'allow';
    permission.bash = bashRules;
  }

  for (const raw of disallowedTools) {
    const parsed = parseToolPattern(raw);
    if (parsed.kind === 'bash_all') {
      bashAllDenied = true;
    } else if (parsed.kind === 'bash_prefix') {
      if (!permission.bash) {
        permission.bash = mode === 'write' ? { '*': 'allow' } : {};
      }
      permission.bash[parsed.glob] = 'deny';
    } else if (parsed.kind === 'tool' && !parsed.arg && TOOL_MAP[parsed.tool]) {
      permission[TOOL_MAP[parsed.tool]] = 'deny';
    } else {
      unsupported.push(`disallowed_tools entry '${raw}'`);
    }
  }

  if (bashAllDenied) {
    permission.bash = 'deny';
  }

  return {
    permission: Object.keys(permission).length ? permission : null,
    unsupported,
  };
}

function buildOpenCodeArgs(candidate, prompt, { mode, attachment = null, sessionArgs = [] } = {}) {
  // `-f` is an array option, so it swallows following positionals; keep it last.
  const attach = attachment ? ['-f', String(attachment)] : [];
  if (mode === 'write') {
    return ['opencode', 'run', '--auto', '--standalone', '--format', 'json', '-m', candidate.model, ...sessionArgs, prompt, ...attach];
  }
  return ['opencode', 'run', '--standalone', '--format', 'json', '-m', candidate.model, '--agent', 'plan', ...sessionArgs, prompt, ...attach];
}

/** Build an `opencode run` command that starts a new session (or uses an explicit `--session <id>`). */
export function buildStartCommand(candidate, prompt, { mode, attachment = null, session = null } = {}) {
  const sessionArgs = session?.id ? ['--session', session.id] : [];
  return buildOpenCodeArgs(candidate, prompt, { mode, attachment, sessionArgs });
}

/** Build an `opencode run` command that resumes a session via `--session <id>` (or `--continue` if no ID). */
export function buildResumeCommand(candidate, prompt, { mode, attachment = null, session = null } = {}) {
  const sessionArgs = session?.id ? ['--session', session.id] : ['--continue'];
  return buildOpenCodeArgs(candidate, prompt, { mode, attachment, sessionArgs });
}

export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

/** Extra environment variables for opencode: `OPENCODE_CONFIG_CONTENT` when tool lists are configured. */
export function buildEnv(_candidate, { mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const { permission } = buildOpenCodePermissions({ mode, allowedTools, disallowedTools, approval });
  return permission ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission }) } : {};
}

export function toolListWarnings({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const { unsupported } = buildOpenCodePermissions({ mode, allowedTools, disallowedTools, approval });
  return unsupported.map((item) => `warning: opencode cannot natively enforce ${item} and ignored it`);
}

export function approvalNote(approval = []) {
  return approval.length
    ? `note: opencode relies on prompt instructions for approval patterns (${approval.join(', ')}); non-interactive opencode run has no external approval hook`
    : null;
}

/** Extract a session ID from a single streamed stdout JSON line, if present. */
export function extractSessionIdFromLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const ev = JSON.parse(trimmed);
    const sid = ev?.sessionID ?? ev?.session_id ?? ev?.part?.sessionID ?? ev?.info?.sessionID;
    return typeof sid === 'string' && sid.trim() ? sid.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Parse `opencode run --format json` NDJSON output for answer text, session ID, usage, cost, and model.
 * Falls back to plain text when stdout contains no recognized OpenCode JSON events.
 */
export function parseOutput(stdoutText = '') {
  const raw = String(stdoutText ?? '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let recognizedJson = false;
  let sessionId = null;
  let actualModel = null;
  const textParts = [];
  let inputTokens = null;
  let outputTokens = null;
  let cachedTokens = null;
  let costUsd = null;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    if (typeof ev.type !== 'string' && !('sessionID' in ev) && !('session_id' in ev)) continue;
    recognizedJson = true;

    const sid = ev.sessionID ?? ev.session_id ?? ev.part?.sessionID ?? ev.info?.sessionID;
    if (typeof sid === 'string' && sid.trim()) sessionId = sid.trim();

    const model = ev.model ?? ev.part?.model ?? ev.part?.modelID ?? ev.info?.modelID;
    if (typeof model === 'string' && model.trim()) actualModel = model.trim();

    if (ev.type === 'text') {
      const text = typeof ev.part?.text === 'string' ? ev.part.text : (typeof ev.text === 'string' ? ev.text : null);
      if (text !== null) textParts.push(text);
    }

    const tokens = ev.part?.tokens ?? ev.tokens ?? ev.usage;
    if (tokens && typeof tokens === 'object') {
      const rawInp = nonNegNum(tokens.input) ?? nonNegNum(tokens.input_tokens);
      const out = nonNegNum(tokens.output) ?? nonNegNum(tokens.output_tokens);
      const cacheRead = nonNegNum(tokens.cache?.read) ?? nonNegNum(tokens.cache_read_input_tokens);
      const cacheWrite = nonNegNum(tokens.cache?.write) ?? nonNegNum(tokens.cache_creation_input_tokens);
      const directCached = nonNegNum(tokens.cached) ?? nonNegNum(tokens.cached_tokens);
      // Unified semantics: cached_tokens = tokens READ from cache only;
      // input_tokens = all non-cached input, including cache creation (cache.write).
      const inp = (rawInp !== null || cacheWrite !== null)
        ? (rawInp ?? 0) + (cacheWrite ?? 0)
        : null;
      const cached = cacheRead !== null ? cacheRead : directCached;
      if (inp !== null) inputTokens = (inputTokens ?? 0) + inp;
      if (out !== null) outputTokens = (outputTokens ?? 0) + out;
      if (cached !== null) cachedTokens = (cachedTokens ?? 0) + cached;
    }

    const cost = nonNegNum(ev.part?.cost) ?? nonNegNum(ev.cost) ?? nonNegNum(ev.cost_usd);
    if (cost !== null) costUsd = (costUsd ?? 0) + cost;
  }

  if (!recognizedJson) {
    return { answer: raw, sessionId: null, usage: null, costUsd: null, actualModel: null };
  }
  const usage = inputTokens !== null || outputTokens !== null || cachedTokens !== null
    ? { inputTokens, outputTokens, cachedTokens }
    : null;
  return {
    answer: textParts.join(''),
    sessionId,
    usage,
    costUsd: costUsd === null ? null : Math.round(costUsd * 1e8) / 1e8,
    actualModel,
  };
}

export function warnings(candidate) {
  return candidate.effort
    ? [`warning: effort '${candidate.effort}' is not supported by opencode and was ignored`]
    : [];
}

/** `--auto` approves commands in write mode; the read-only plan agent may ask for permission and be denied. */
export function communicationNote(mode) {
  return mode === 'write'
    ? null
    : 'note: the opencode plan agent may deny `crewboss notify` / `crewboss inbox`; if they fail, say so in the answer';
}
