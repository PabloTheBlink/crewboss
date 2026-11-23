/** Render a candidate as tool:model[@effort]. */
export function formatCandidateLabel(candidate) {
  return `${candidate.tool}:${candidate.model}${candidate.effort ? `@${candidate.effort}` : ''}`;
}
