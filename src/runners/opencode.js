/** Runner for the `opencode` CLI. The working directory is the process cwd: opencode 2.4.5 dropped `--dir`. */

export const ANSWER_ON_STDOUT = true;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = true;

export function buildCommand(candidate, prompt, { mode, attachment = null } = {}) {
  // `-f` is an array option, so it swallows following positionals; keep it last.
  const attach = attachment ? ['-f', String(attachment)] : [];
  if (mode === 'write') {
    return ['opencode', 'run', '--auto', '--standalone', '-m', candidate.model, prompt, ...attach];
  }
  return ['opencode', 'run', '--standalone', '-m', candidate.model, '--agent', 'plan', prompt, ...attach];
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
