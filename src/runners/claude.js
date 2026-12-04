/** Runner for the Claude Code CLI (`claude`). */
import { assertCommunicationAllowed, claudeAllowedTools } from '../events.js';

/** The answer is the process stdout, which the launcher writes to answer.md. */
export const ANSWER_ON_STDOUT = true;
export const SUPPORTS_ATTACHMENT = false;
/** Honours allowed_tools / disallowed_tools (in both modes). */
export const SUPPORTS_TOOL_LISTS = true;

/**
 * Build the `claude` command. The working directory is the process cwd. Agents are always
 * allowed `crewboss notify` and `crewboss inbox` (see events.js), plus SendMessage and ListAgents
 * when a live session was named with `notify`.
 */
export function buildCommand(candidate, prompt, { mode, allowedTools = [], disallowedTools = [], notify = null, session = null } = {}) {
  assertCommunicationAllowed(disallowedTools);
  const allowed = claudeAllowedTools(allowedTools, { notify });
  const cmd = [
    'claude', '-p', prompt,
    '--model', candidate.model,
    '--output-format', 'text',
    '--permission-mode', mode === 'write' ? 'acceptEdits' : 'plan',
  ];
  // `session` = {id, resume}: --session-id fixes the id of a new conversation (so crewboss knows it
  // without parsing JSON output and answer.md stays plain text); --resume <id> continues it.
  if (session?.id) cmd.push(session.resume ? '--resume' : '--session-id', session.id);
  cmd.push('--allowedTools', allowed.join(','));
  if (disallowedTools.length) cmd.push('--disallowedTools', disallowedTools.join(','));
  return cmd;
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
