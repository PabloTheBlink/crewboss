/** Runner for the `agy` CLI. The working directory is the process cwd. */

export const ANSWER_ON_STDOUT = true;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = false;

// The terminal sandbox enforces read-only access. The wildcard is needed for
// real command forms such as options and pipelines.
const READ_SETTINGS = JSON.stringify({ permissions: { allow: ['command(*)'] } });

export function buildCommand(candidate, prompt, { mode } = {}) {
  const effort = candidate.effort ? ['--effort', candidate.effort] : [];
  if (mode === 'write') {
    return ['agy', '--model', candidate.model, '--output-format', 'text', ...effort,
      '--dangerously-skip-permissions', `-p=${prompt}`];
  }
  return ['agy', '-p', prompt, '--model', candidate.model, '--sandbox',
    '--settings', READ_SETTINGS, '--output-format', 'text', ...effort];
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
