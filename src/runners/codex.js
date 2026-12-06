/** Runner for the Codex CLI (`codex exec`). */
import path from 'node:path';

/** Codex writes the answer itself with -o; stdout and stderr go to agent.log. */
export const ANSWER_ON_STDOUT = false;
/** allowed_tools / disallowed_tools are not mapped: the launcher notes it in agent.log. */
export const SUPPORTS_TOOL_LISTS = false;
export const SUPPORTS_ATTACHMENT = false;

export function buildCommand(candidate, prompt, { runDir, workDir, storeDir, mode } = {}) {
  const sandbox = mode === 'write' ? 'workspace-write' : 'read-only';
  const cmd = ['codex', 'exec', '-C', String(workDir), '-s', sandbox, '-m', candidate.model, '-c', 'features.apps=false'];
  if (mode === 'write' && candidate.network === true) cmd.push('-c', 'sandbox_workspace_write.network_access=true');
  if (mode === 'write' && storeDir) cmd.push('--add-dir', storeDir);
  if (candidate.effort) cmd.push('-c', `model_reasoning_effort=${candidate.effort}`);
  return [...cmd, '-o', path.join(runDir, 'answer.md'), prompt];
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
