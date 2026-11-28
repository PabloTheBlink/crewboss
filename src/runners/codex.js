/** Runner for the Codex CLI (`codex exec`). */
import path from 'node:path';

/** Codex writes the answer itself with -o; stdout and stderr go to agent.log. */
export const ANSWER_ON_STDOUT = false;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = false;

export function buildCommand(candidate, prompt, { runDir, workDir, mode } = {}) {
  const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', sandbox, '-m', candidate.model, '-c', 'features.apps=false'];
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '-o', path.join(runDir, 'answer.md'), prompt];
}

export function warnings() {
  return [];
}

/** The sandbox keeps the agent from writing the store (outside its working directory), or from running anything at all. */
export function communicationNote(mode) {
  return mode === 'write'
    ? 'note: the codex workspace-write sandbox may block `crewboss notify` / `crewboss inbox` (they write the crewboss store, outside the working directory); if they fail, say so in the answer'
    : 'note: the codex read-only sandbox blocks `crewboss notify` / `crewboss inbox` (they write the crewboss store); the agent cannot talk to whoever launched it';
}
