/** Runner for the Codex CLI (`codex exec`). */
import path from 'node:path';

/** Codex writes the answer itself with -o; stdout and stderr go to agent.log. */
export const ANSWER_ON_STDOUT = false;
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
