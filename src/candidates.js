/** Choose which tool:model candidates to try for a run. */
import { EFFORTS, validModel } from './config.js';
import { TOOLS } from './runners/index.js';

/** Parse `<tool>:<model>[@effort]` into a candidate. */
export function parseModelArg(arg) {
  const colon = arg.indexOf(':');
  if (colon === -1) throw new Error(`invalid --model format '${arg}', expected <tool>:<model>[@effort]`);
  const tool = arg.slice(0, colon).trim();
  const rest = arg.slice(colon + 1);
  if (!TOOLS.has(tool)) {
    throw new Error(`invalid tool '${tool}' in --model, expected one of ${[...TOOLS].sort().join(', ')}`);
  }
  let model = rest.trim();
  let effort = null;
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    model = rest.slice(0, at).trim();
    effort = rest.slice(at + 1).trim();
    if (!EFFORTS.includes(effort)) {
      throw new Error(`invalid effort '${effort}' in --model, expected one of ${EFFORTS.join(', ')}`);
    }
  }
  if (!validModel(model)) throw new Error(`invalid model '${model}' in --model`);
  const candidate = { tool, model, paid: false };
  if (effort) candidate.effort = effort;
  return candidate;
}

/** Usable candidates in tier order, plus the skipped ones with their reason. */
export function selectCandidates(size, tiers, { allowPaid = false, forced = null } = {}) {
  if (forced) return { usable: [forced], skipped: [] };
  if (!(size in tiers)) throw new Error(`unknown tier size: '${size}'`);
  const usable = [];
  const skipped = [];
  for (const candidate of tiers[size]) {
    if (candidate.paid && !allowPaid) {
      skipped.push({ candidate, reason: 'paid model not allowed without --allow-paid' });
    } else {
      usable.push(candidate);
    }
  }
  return { usable, skipped };
}

export function formatCandidateLabel(candidate) {
  return `${candidate.tool}:${candidate.model}${candidate.effort ? `@${candidate.effort}` : ''}`;
}
