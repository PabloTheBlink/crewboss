/** Shared steps for an agent, routine, or duty round. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, selectCandidates } from './candidates.js';
import { assertCommunicationAllowed, recordFinished, recordStarted } from './events.js';
import { quotaReason } from './quota.js';
import { newRunDir } from './rundir.js';
import * as runners from './runners/index.js';

export async function selectRoundCandidates(config, { tier = null, forced = null, fixed = null,
  allowPaid = false, quota = null, which = null, warn = () => {} } = {}) {
  if (fixed) {
    if (!which(fixed.tool)) throw new Error(`Required binary '${fixed.tool}' not found in PATH: ${process.env.PATH ?? ''}`);
    const candidate = { ...fixed, paid: false };
    const reason = await quotaReason(quota, candidate);
    return { usable: reason ? [] : [candidate], skipped: reason ? [{ candidate, reason }] : [] };
  }
  return selectCandidates(tier, config.tiers, { allowPaid, forced, quota, warn });
}

export function beginRound(store, { kind, name, base = null, when = undefined, prompt = null,
  runId = null, startedMessage = null, ...fields }) {
  const runDir = base ? newRunDir(base, when) : null;
  const id = runId === null ? store.startRun({ kind, name, logDir: runDir, ...fields })
    : store.claimAgentRun(runId, name, { logDir: runDir, ...fields });
  if (prompt !== null && runDir) writeRoundPrompt(runDir, prompt);
  if (startedMessage !== null) startRound(store, id, startedMessage);
  return { id, runDir };
}

export function startRound(store, id, message) { recordStarted(store, id, message); }

export function writeRoundPrompt(runDir, prompt, { disallowedTools = [], where = '', candidates = [] } = {}) {
  fs.writeFileSync(path.join(runDir, 'prompt.txt'), prompt, 'utf8');
  assertRoundCommunication(candidates, disallowedTools, where);
}

export function assertRoundCommunication(candidates, disallowedTools = [], where = '') {
  if (candidates.some((candidate) => candidate.tool === 'claude')) assertCommunicationAllowed(disallowedTools, where);
}

export async function launchRound({ candidates, prompt, runDir, workDir, options = {},
  startupFailure = null }) {
  const result = await runners.launchWithFallback(candidates, prompt, runDir, workDir, options);
  if (!result.chosen && startupFailure) throw new Error(startupFailure(result.skipped));
  const answerPath = path.join(runDir, 'answer.md');
  return { ...result, answerPath, answer: fs.existsSync(answerPath) ? fs.readFileSync(answerPath, 'utf8') : '' };
}

export function finishRound(store, id, fields, { answerPath = null, event = false } = {}) {
  store.finishRun(id, fields);
  if (event) recordFinished(store, id, { answerPath });
}

export function skippedReasons(skipped) {
  return skipped.map((item) => `${formatCandidateLabel(item.candidate)}: ${item.reason}`).join('; ');
}
