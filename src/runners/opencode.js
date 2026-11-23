/** Runner for the `opencode` CLI. */

export const ANSWER_ON_STDOUT = true;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = true;

export function buildCommand(candidate, prompt, { workDir, mode, attachment = null } = {}) {
  const attach = attachment ? ['-f', String(attachment)] : [];
  if (mode === 'write') {
    return ['opencode', 'run', '--auto', '-m', candidate.model, '--dir', String(workDir), ...attach, prompt];
  }
  return ['opencode', 'run', '-m', candidate.model, '--agent', 'plan', ...attach, prompt];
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
    : 'note: the opencode plan agent may deny `foreman notify` / `foreman inbox`; if they fail, say so in the answer';
}
