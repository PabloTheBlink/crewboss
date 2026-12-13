/**
 * Runner for the Claude Code CLI (`claude`).
 *
 * Assumed CLI version: Claude Code 2.1.282 (2.1.x).
 * Relied-on flags:
 * - `-p <prompt>`: non-interactive print mode;
 * - `--model <model>`: model alias or full ID;
 * - `--output-format stream-json --verbose`: streams NDJSON events live and emits a final
 *   `{"type":"result",...}` object with `result`, `session_id`, `usage`, `total_cost_usd`, and `modelUsage`;
 * - `--permission-mode plan|acceptEdits`: read vs write mode;
 * - `--session-id <uuid>`: assigns a known UUID to a new session;
 * - `--resume <id>`: resumes an existing session by ID;
 * - `--allowedTools <list>` / `--disallowedTools <list>`: natively enforces all tool, Bash prefix, and MCP patterns;
 * - `--mcp-config <json>` + `--permission-prompt-tool mcp__crewboss__permission_prompt` + `--settings {"permissions":{"ask":[...]}}`:
 *   natively routes approval patterns and tools outside `--allowedTools` through crewboss's MCP `permission_prompt` -> `approval_request`.
 */
import { assertCommunicationAllowed, claudeAllowedTools } from '../events.js';
import { BIN_PATH } from '../units.js';

/** The answer is extracted from stdout (stream-json result or plain text) and written to answer.md. */
export const ANSWER_ON_STDOUT = true;
export const SUPPORTS_ATTACHMENT = false;
/** Natively enforces allowed_tools, disallowed_tools, and approval patterns. */
export const SUPPORTS_TOOL_LISTS = true;

export const CAPABILITIES = Object.freeze({
  resume: true,
  steer: true,
  usage: true,
  cost: true,
  clientSessionId: true,
  toolLists: Object.freeze(['tool', 'bash_prefix', 'mcp_tool']),
  approvals: 'native',
});

function nonNegNum(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function buildPermissionPromptArgs({ allowedTools = [], approval = [], configPath = null } = {}) {
  if (!configPath || (approval.length === 0 && allowedTools.length === 0)) return [];
  const mcpConfig = JSON.stringify({
    mcpServers: {
      crewboss: {
        command: process.execPath,
        args: [BIN_PATH, '--config', configPath, 'mcp', '--permission-prompt'],
      },
    },
  });
  const args = [
    '--mcp-config', mcpConfig,
    '--permission-prompt-tool', 'mcp__crewboss__permission_prompt',
  ];
  if (approval.length) {
    args.push('--settings', JSON.stringify({ permissions: { ask: approval } }));
  }
  return args;
}

function baseCommand(candidate, prompt, {
  mode, allowedTools = [], disallowedTools = [], approval = [], notify = null, configPath = null,
} = {}) {
  assertCommunicationAllowed(disallowedTools);
  const approvalSet = new Set(approval);
  const filteredAllowed = allowedTools.filter((tool) => !approvalSet.has(tool));
  const allowed = claudeAllowedTools(filteredAllowed, { notify });
  return {
    cmd: [
      'claude', '-p', prompt,
      '--model', candidate.model,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', mode === 'write' ? 'acceptEdits' : 'plan',
    ],
    allowed,
    disallowedTools,
    permissionPromptArgs: buildPermissionPromptArgs({ allowedTools, approval, configPath }),
  };
}

/** Build a `claude` command that starts a new session (optionally pinning `--session-id`). */
export function buildStartCommand(candidate, prompt, {
  mode, allowedTools = [], disallowedTools = [], approval = [], notify = null, session = null, configPath = null,
} = {}) {
  const { cmd, allowed, permissionPromptArgs } = baseCommand(candidate, prompt, {
    mode, allowedTools, disallowedTools, approval, notify, configPath,
  });
  if (session?.id) cmd.push('--session-id', session.id);
  cmd.push(...permissionPromptArgs);
  cmd.push('--allowedTools', allowed.join(','));
  if (disallowedTools.length) cmd.push('--disallowedTools', disallowedTools.join(','));
  return cmd;
}

/** Build a `claude` command that resumes an existing session via `--resume <id>`. */
export function buildResumeCommand(candidate, prompt, {
  mode, allowedTools = [], disallowedTools = [], approval = [], notify = null, session = null, configPath = null,
} = {}) {
  if (!session?.id) throw new Error('claude resume requires session.id');
  const { cmd, allowed, permissionPromptArgs } = baseCommand(candidate, prompt, {
    mode, allowedTools, disallowedTools, approval, notify, configPath,
  });
  cmd.push('--resume', session.id);
  cmd.push(...permissionPromptArgs);
  cmd.push('--allowedTools', allowed.join(','));
  if (disallowedTools.length) cmd.push('--disallowedTools', disallowedTools.join(','));
  return cmd;
}

/**
 * Build the `claude` command. The working directory is the process cwd. Agents are always
 * allowed `crewboss notify` and `crewboss inbox` (see events.js), plus SendMessage and ListAgents
 * when a live session was named with `notify`.
 */
export function buildCommand(candidate, prompt, opts = {}) {
  if (opts?.session?.resume) return buildResumeCommand(candidate, prompt, opts);
  return buildStartCommand(candidate, prompt, opts);
}

export function buildEnv() {
  return {};
}

export function toolListWarnings() {
  return [];
}

/** Claude Code enforces approval patterns natively via --permission-prompt-tool. */
export function approvalNote() {
  return null;
}

/** Extract a session ID from a single streamed stdout JSON line, if present. */
export function extractSessionIdFromLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const ev = JSON.parse(trimmed);
    return typeof ev?.session_id === 'string' && ev.session_id.trim() ? ev.session_id.trim() : null;
  } catch {
    return null;
  }
}

function parseUsageObject(u) {
  if (!u || typeof u !== 'object') return null;
  const rawInput = nonNegNum(u.input_tokens);
  const outputTokens = nonNegNum(u.output_tokens);
  const cacheRead = nonNegNum(u.cache_read_input_tokens);
  const cacheCreate = nonNegNum(u.cache_creation_input_tokens);
  const directCached = nonNegNum(u.cached_tokens);
  // Unified semantics: cached_tokens = tokens READ from cache only;
  // input_tokens = all non-cached input, including cache creation.
  const inputTokens = (rawInput !== null || cacheCreate !== null)
    ? (rawInput ?? 0) + (cacheCreate ?? 0)
    : null;
  const cachedTokens = cacheRead !== null ? cacheRead : directCached;
  if (inputTokens === null && outputTokens === null && cachedTokens === null) return null;
  return { inputTokens, outputTokens, cachedTokens };
}

function assistantText(ev) {
  const content = ev?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

/**
 * Parse Claude Code stdout (`--output-format stream-json --verbose` or `--output-format json`).
 * Falls back to plain text when stdout contains no recognized Claude JSON events.
 */
export function parseOutput(stdoutText = '') {
  const raw = String(stdoutText ?? '');
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let recognizedJson = false;
  let sessionId = null;
  let resultText = null;
  let lastAssistantText = null;
  let usage = null;
  let costUsd = null;
  let actualModel = null;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    if (typeof ev.type !== 'string' && !('result' in ev) && !('session_id' in ev) && !('usage' in ev)) continue;
    recognizedJson = true;

    if (typeof ev.session_id === 'string' && ev.session_id.trim()) sessionId = ev.session_id.trim();
    if (typeof ev.model === 'string' && ev.model.trim()) actualModel = ev.model.trim();
    if (typeof ev.message?.model === 'string' && ev.message.model.trim()) actualModel = ev.message.model.trim();
    if (ev.modelUsage && typeof ev.modelUsage === 'object') {
      const models = Object.keys(ev.modelUsage).filter((m) => typeof m === 'string' && m.trim());
      if (models.length) actualModel = models[0];
    }

    if (ev.type === 'assistant') {
      const txt = assistantText(ev);
      if (txt) lastAssistantText = txt;
    }

    if (ev.type === 'result' || ('result' in ev && ('usage' in ev || 'total_cost_usd' in ev || 'session_id' in ev))) {
      if (typeof ev.result === 'string') resultText = ev.result;
      const parsedUsage = parseUsageObject(ev.usage);
      if (parsedUsage) usage = parsedUsage;
      const cost = nonNegNum(ev.total_cost_usd) ?? nonNegNum(ev.cost_usd);
      if (cost !== null) costUsd = cost;
    }
  }

  if (!recognizedJson) {
    return { answer: raw, sessionId: null, usage: null, costUsd: null, actualModel: null };
  }
  return {
    answer: resultText ?? lastAssistantText ?? '',
    sessionId,
    usage,
    costUsd,
    actualModel,
  };
}

/** Notes about candidate options this CLI cannot honour. */
export function warnings(candidate) {
  return candidate.effort
    ? [`warning: effort '${candidate.effort}' is not supported by claude and was ignored`]
    : [];
}

/** Claude Code runs the channel commands with the permissions buildCommand grants: no extra note. */
export function communicationNote() {
  return null;
}
