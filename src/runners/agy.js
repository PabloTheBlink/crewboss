/**
 * Runner for the `agy` CLI. The working directory is the process cwd.
 *
 * Assumed CLI version: agy 1.5.30.
 * Relied-on flags:
 * - `--model <model>`, `--effort <effort>` (optional);
 * - `--output-format stream-json`: streams NDJSON events live in print mode (`-p` / `-p=<prompt>`);
 * - `--resume <id>` (alias for `--conversation`): resumes a previous conversation by ID;
 * - `--sandbox --settings <JSON>` (read mode) / `--dangerously-skip-permissions` (write mode without tool lists);
 * - When `allowed_tools` or `disallowed_tools` are present, write mode drops `--dangerously-skip-permissions`
 *   and passes `--mode accept-edits --settings '{"permissions":{"allow":[...],"deny":[...]}}'` (or
 *   `--sandbox --mode plan` when both `Edit` and `Write` are disallowed). Command rules use agy's `command(...)`
 *   syntax; non-command patterns that `--settings` cannot express emit per-pattern warnings.
 * - Approvals: `agy` `PreToolUse` hooks are loaded from `.agents/hooks.json` or `~/.gemini/config/hooks.json`
 *   (no per-invocation `--hooks` flag); to avoid mutating the workspace, `approval` patterns rely on prompt
 *   instructions (`crewboss approval request`) — declared honestly in `CAPABILITIES.approvals`.
 * - NDJSON events:
 *   - `{"event":"init","conversation_id":"...","init":{"model":"..."}}`
 *   - `{"event":"step_update","step_update":{"conversation_id","step_index","state","step_type","text_delta"?,"usage"?}}`
 *   - `{"event":"result","result":{"conversation_id","status":"SUCCESS"|...,"response":"...","usage":{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens}}}`
 */
import { parseToolPattern } from './patterns.js';

export const ANSWER_ON_STDOUT = true;
/** Natively enforces Bash command allow/deny via --settings permissions and read-only sandbox for Edit+Write. */
export const SUPPORTS_TOOL_LISTS = true;
export const SUPPORTS_ATTACHMENT = false;

export const CAPABILITIES = Object.freeze({
  resume: true,
  steer: true,
  usage: true,
  cost: false,
  clientSessionId: false,
  toolLists: Object.freeze(['bash_prefix', 'write_sandbox']),
  approvals: 'instruction',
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

/**
 * Translate crewboss tool lists into agy `--settings` permissions (`command(...)`) and sandbox/mode flags.
 * Returns `{ hasLists, readOnly, settingsJson, unsupported }`.
 */
export function buildAgyPolicy({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const hasLists = allowedTools.length > 0 || disallowedTools.length > 0;
  if (!hasLists) {
    return {
      hasLists: false,
      readOnly: mode === 'read',
      settingsJson: mode === 'read' ? READ_SETTINGS : null,
      unsupported: [],
    };
  }

  const allow = [];
  const deny = [];
  const unsupported = [];
  let bashAllDenied = false;

  const disallowedParsed = disallowedTools.map((raw) => ({ raw, parsed: parseToolPattern(raw) }));
  const disallowedToolsSet = new Set(
    disallowedParsed.filter(({ parsed }) => parsed.kind === 'tool' && !parsed.arg).map(({ parsed }) => parsed.tool),
  );
  const editsBlocked = disallowedToolsSet.has('Edit') && disallowedToolsSet.has('Write');
  const readOnly = mode === 'read' || editsBlocked;

  if (allowedTools.length) {
    allow.push('command(crewboss notify *)', 'command(crewboss inbox *)');
    if (approval.length) allow.push('command(crewboss approval *)');
    for (const raw of allowedTools) {
      const parsed = parseToolPattern(raw);
      if (parsed.kind === 'bash_all') {
        allow.push('command(*)');
      } else if (parsed.kind === 'bash_prefix') {
        allow.push(`command(${parsed.glob})`);
      } else {
        unsupported.push(`allowed_tools entry '${raw}'`);
      }
    }
  } else {
    allow.push('command(*)');
  }

  for (const { raw, parsed } of disallowedParsed) {
    if (parsed.kind === 'bash_all') {
      bashAllDenied = true;
    } else if (parsed.kind === 'bash_prefix') {
      deny.push(`command(${parsed.glob})`);
    } else if (editsBlocked && (parsed.tool === 'Edit' || parsed.tool === 'Write') && !parsed.arg) {
      // Enforced via --sandbox --mode plan.
    } else {
      unsupported.push(`disallowed_tools entry '${raw}'`);
    }
  }

  const finalAllow = bashAllDenied ? [] : [...new Set(allow)];
  const finalDeny = bashAllDenied ? ['command(*)'] : [...new Set(deny)];
  const permissions = {};
  if (finalAllow.length) permissions.allow = finalAllow;
  if (finalDeny.length) permissions.deny = finalDeny;

  return {
    hasLists: true,
    readOnly,
    settingsJson: JSON.stringify({ permissions }),
    unsupported,
  };
}

/** Build an `agy` command that starts a new conversation. */
export function buildStartCommand(candidate, prompt, { mode, allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  const policy = buildAgyPolicy({ mode, allowedTools, disallowedTools, approval });
  if (!policy.hasLists) {
    if (mode === 'write') {
      return ['agy', '--model', candidate.model, '--output-format', 'stream-json', ...effort,
        '--dangerously-skip-permissions', `-p=${prompt}`];
    }
    return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox',
      '--settings', READ_SETTINGS, '--output-format', 'stream-json', ...effort];
  }
  if (policy.readOnly) {
    return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox', '--mode', 'plan',
      '--settings', policy.settingsJson, '--output-format', 'stream-json', ...effort];
  }
  return ['agy', '--model', candidate.model, '--mode', 'accept-edits',
    '--settings', policy.settingsJson, '--output-format', 'stream-json', ...effort, `-p=${prompt}`];
}

/** Build an `agy` command that resumes an existing conversation via `--resume <id>`. */
export function buildResumeCommand(candidate, prompt, { mode, allowedTools = [], disallowedTools = [], approval = [], session = null } = {}) {
  if (!session?.id) throw new Error('agy resume requires session.id');
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  const policy = buildAgyPolicy({ mode, allowedTools, disallowedTools, approval });
  if (!policy.hasLists) {
    if (mode === 'write') {
      return ['agy', '--model', candidate.model, '--output-format', 'stream-json', ...effort,
        '--resume', session.id, '--dangerously-skip-permissions', `-p=${prompt}`];
    }
    return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox',
      '--settings', READ_SETTINGS, '--output-format', 'stream-json', ...effort,
      '--resume', session.id];
  }
  if (policy.readOnly) {
    return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox', '--mode', 'plan',
      '--settings', policy.settingsJson, '--output-format', 'stream-json', ...effort,
      '--resume', session.id];
  }
  return ['agy', '--model', candidate.model, '--mode', 'accept-edits',
    '--settings', policy.settingsJson, '--output-format', 'stream-json', ...effort,
    '--resume', session.id, `-p=${prompt}`];
}

export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

export function buildEnv() {
  return {};
}

export function toolListWarnings({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const { unsupported } = buildAgyPolicy({ mode, allowedTools, disallowedTools, approval });
  return unsupported.map((item) => `warning: agy cannot natively enforce ${item} and ignored it`);
}

export function approvalNote(approval = []) {
  return approval.length
    ? `note: agy relies on prompt instructions for approval patterns (${approval.join(', ')}); PreToolUse hooks require workspace/user hooks.json rather than a per-run flag`
    : null;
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
