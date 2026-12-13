/**
 * Runner for the Codex CLI (`codex exec`).
 *
 * Assumed CLI version: codex-cli 0.157.0.
 * Relied-on flags & enforcement:
 * - `codex exec -C <dir> -s <workspace-write|read-only> -m <model> -c features.apps=false --json -o <file> <prompt>`:
 *   starts a new non-interactive session, writing the final answer to `-o` and emitting JSONL events to stdout;
 * - `codex exec -C <dir> -s <sandbox> [--add-dir <dir>] resume -m <model> -c features.apps=false --json -o <file> <session_id> <prompt>`:
 *   resumes a previous session by UUID;
 * - Tool lists (`allowed_tools` / `disallowed_tools`):
 *   - `disallowed_tools` containing both `Edit` and `Write` forces `-s read-only`;
 *   - `disallowed_tools` containing bare `Bash`/`Bash(*)` sets `-c features.shell_tool=false`;
 *   - `Bash(<prefix>:*)` rules are written as Codex execpolicy Starlark `prefix_rule(pattern=[...], decision="forbidden"|"allow")`
 *     into `$CODEX_HOME/rules/crewboss.rules` inside a per-run temporary `CODEX_HOME`;
 *   - Patterns codex cannot express (non-bash tools, or default-deny for unlisted shell commands in `allowed_tools`)
 *     emit per-pattern warnings in `agent.log`.
 * - Approvals: non-interactive `codex exec` has no external approval command hook, so `approval` patterns
 *   rely on prompt instructions (`crewboss approval request`) — declared honestly in `CAPABILITIES.approvals`.
 * - JSONL output fields: `thread.started` (`thread_id`), `session.created` / `session_meta` (`session_id` / `payload.id`),
 *   `token_count` events (`info.total_token_usage`), and `turn.completed` (`usage`).
 */
import path from 'node:path';

import { parseToolPattern } from './patterns.js';

/** Codex writes the answer itself with -o; stdout (JSONL events) and stderr go to agent.log. */
export const ANSWER_ON_STDOUT = false;
/** Enforces write sandbox, shell tool toggle, and execpolicy prefix deny rules; warns for unmappable patterns. */
export const SUPPORTS_TOOL_LISTS = true;
export const SUPPORTS_ATTACHMENT = false;

export const CAPABILITIES = Object.freeze({
  resume: true,
  steer: true,
  usage: true,
  cost: false,
  clientSessionId: false,
  toolLists: Object.freeze(['bash_prefix_deny', 'shell_toggle', 'write_sandbox']),
  approvals: 'instruction',
});

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Translate crewboss allowed_tools / disallowed_tools into codex flags and execpolicy `.rules`.
 * Returns `{ sandbox, disableShell, execpolicyRules, unsupported }`.
 */
export function buildCodexPolicy({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const unsupported = [];
  const rules = [];
  let disableShell = false;

  const disallowedParsed = disallowedTools.map((raw) => ({ raw, parsed: parseToolPattern(raw) }));
  const disallowedToolsSet = new Set(
    disallowedParsed.filter(({ parsed }) => parsed.kind === 'tool' && !parsed.arg).map(({ parsed }) => parsed.tool),
  );
  const editsBlocked = disallowedToolsSet.has('Edit') && disallowedToolsSet.has('Write');
  const sandbox = mode === 'write' && !editsBlocked ? 'workspace-write' : 'read-only';

  for (const { raw, parsed } of disallowedParsed) {
    if (parsed.kind === 'bash_all') {
      disableShell = true;
    } else if (parsed.kind === 'bash_prefix' && parsed.tokens.length) {
      rules.push(`prefix_rule(pattern=${JSON.stringify(parsed.tokens)}, decision="forbidden")`);
    } else if (editsBlocked && (parsed.tool === 'Edit' || parsed.tool === 'Write') && !parsed.arg) {
      // Enforced via -s read-only.
    } else {
      unsupported.push(`disallowed_tools entry '${raw}'`);
    }
  }

  let hasBashAllow = false;
  for (const raw of allowedTools) {
    const parsed = parseToolPattern(raw);
    if (parsed.kind === 'bash_prefix' && parsed.tokens.length) {
      hasBashAllow = true;
      rules.push(`prefix_rule(pattern=${JSON.stringify(parsed.tokens)}, decision="allow")`);
      unsupported.push(`allowed_tools allowlist default-deny for '${raw}' (codex execpolicy adds prefix allow but cannot default-deny unlisted shell commands)`);
    } else if (parsed.kind === 'bash_all') {
      // Shell is enabled by default unless disallowed.
    } else {
      unsupported.push(`allowed_tools entry '${raw}'`);
    }
  }

  if (hasBashAllow && !disableShell) {
    rules.push('prefix_rule(pattern=["crewboss", "notify"], decision="allow")');
    rules.push('prefix_rule(pattern=["crewboss", "inbox"], decision="allow")');
    if (approval.length) {
      rules.push('prefix_rule(pattern=["crewboss", "approval"], decision="allow")');
    }
  }

  return {
    sandbox,
    disableShell,
    execpolicyRules: rules.length ? `${rules.join('\n')}\n` : null,
    unsupported,
  };
}

/** Build a `codex exec` command for a new session. */
export function buildStartCommand(candidate, prompt, {
  runDir, workDir, storeDir, mode, allowedTools = [], disallowedTools = [], approval = [],
} = {}) {
  const policy = buildCodexPolicy({ mode, allowedTools, disallowedTools, approval });
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', policy.sandbox, '-m', candidate.model, '-c', 'features.apps=false'];
  if (policy.disableShell) cmd.push('-c', 'features.shell_tool=false');
  if (policy.sandbox === 'workspace-write' && candidate.network === true) cmd.push('-c', 'sandbox_workspace_write.network_access=true');
  if (policy.sandbox === 'workspace-write' && storeDir) cmd.push('--add-dir', storeDir);
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '--json', '-o', path.join(runDir, 'answer.md'), prompt];
}

/** Build a `codex exec ... resume <id> <prompt>` command to continue an existing session. */
export function buildResumeCommand(candidate, prompt, {
  runDir, workDir, storeDir, mode, allowedTools = [], disallowedTools = [], approval = [], session = null,
} = {}) {
  if (!session?.id) throw new Error('codex resume requires session.id');
  const policy = buildCodexPolicy({ mode, allowedTools, disallowedTools, approval });
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', policy.sandbox];
  if (policy.sandbox === 'workspace-write' && storeDir) cmd.push('--add-dir', storeDir);
  cmd.push('resume', '-m', candidate.model, '-c', 'features.apps=false');
  if (policy.disableShell) cmd.push('-c', 'features.shell_tool=false');
  if (policy.sandbox === 'workspace-write' && candidate.network === true) cmd.push('-c', 'sandbox_workspace_write.network_access=true');
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '--json', '-o', path.join(runDir, 'answer.md'), session.id, prompt];
}

export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

export function buildEnv() {
  return {};
}

export function toolListWarnings({ mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const { unsupported } = buildCodexPolicy({ mode, allowedTools, disallowedTools, approval });
  return unsupported.map((item) => `warning: codex cannot natively enforce ${item}`);
}

export function approvalNote(approval = []) {
  return approval.length
    ? `note: codex relies on prompt instructions for approval patterns (${approval.join(', ')}); non-interactive codex exec has no external approval hook`
    : null;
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
