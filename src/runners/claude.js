/** Runner for the Claude Code CLI (`claude`). */

/** The answer is the process stdout, which the launcher writes to answer.md. */
export const ANSWER_ON_STDOUT = true;
export const SUPPORTS_ATTACHMENT = false;

/** Build the `claude` command. The working directory is the process cwd. */
export function buildCommand(candidate, prompt, { mode, allowedTools = [] } = {}) {
  const cmd = [
    'claude', '-p', prompt,
    '--model', candidate.model,
    '--output-format', 'text',
    '--permission-mode', mode === 'write' ? 'acceptEdits' : 'plan',
  ];
  if (mode === 'write' && allowedTools.length) cmd.push('--allowedTools', allowedTools.join(','));
  return cmd;
}

/** Notes about candidate options this CLI cannot honour. */
export function warnings(candidate) {
  return candidate.effort
    ? [`warning: effort '${candidate.effort}' is not supported by claude and was ignored`]
    : [];
}
