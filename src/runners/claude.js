/** Runner for the Claude Code CLI (`claude`). */

/** The answer is the process stdout, which the launcher writes to answer.md. */
export const ANSWER_ON_STDOUT = true;
export const SUPPORTS_ATTACHMENT = false;
/** Honours allowed_tools / disallowed_tools (in both modes). */
export const SUPPORTS_TOOL_LISTS = true;

/** Build the `claude` command. The working directory is the process cwd. */
export function buildCommand(candidate, prompt, { mode, allowedTools = [], disallowedTools = [] } = {}) {
  const cmd = [
    'claude', '-p', prompt,
    '--model', candidate.model,
    '--output-format', 'text',
    '--permission-mode', mode === 'write' ? 'acceptEdits' : 'plan',
  ];
  if (allowedTools.length) cmd.push('--allowedTools', allowedTools.join(','));
  if (disallowedTools.length) cmd.push('--disallowedTools', disallowedTools.join(','));
  return cmd;
}

/** Notes about candidate options this CLI cannot honour. */
export function warnings(candidate) {
  return candidate.effort
    ? [`warning: effort '${candidate.effort}' is not supported by claude and was ignored`]
    : [];
}
