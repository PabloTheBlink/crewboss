/** Runner for the `agy` CLI. The working directory is the process cwd. */

export const ANSWER_ON_STDOUT = true;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = false;

export function buildCommand(candidate, prompt, { mode } = {}) {
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  if (mode === 'write') {
    return ['agy', '--model', candidate.model, '--output-format', 'text', ...effort,
      '--dangerously-skip-permissions', `-p=${prompt}`];
  }
  return ['agy', '-p', prompt, '--model', candidate.model, '--mode', 'plan', '--sandbox', '--output-format', 'text', ...effort];
}

export function warnings() {
  return [];
}

/** Write mode skips permissions, so the commands run; the read-mode sandbox may block them. */
export function communicationNote(mode) {
  return mode === 'write'
    ? null
    : 'note: the agy read-mode sandbox may block `crewboss notify` / `crewboss inbox`; if they fail, say so in the answer';
}
