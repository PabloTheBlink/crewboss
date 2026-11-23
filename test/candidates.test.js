import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatCandidateLabel, parseModelArg, selectCandidates } from '../src/candidates.js';
import { loadTiers } from '../src/config.js';
import { TIERS } from './helpers.js';

test('parseModelArg parses tool:model@effort', () => {
  assert.deepEqual(parseModelArg('claude:opus@high'), { tool: 'claude', model: 'opus', effort: 'high', paid: false });
  assert.deepEqual(parseModelArg('claude:sonnet'), { tool: 'claude', model: 'sonnet', paid: false });
});

test('parseModelArg rejects bad format, unknown tool, bad effort and empty model', () => {
  assert.throws(() => parseModelArg('opus'), /expected <tool>:<model>/);
  assert.throws(() => parseModelArg('nope:model'), /invalid tool/);
  assert.throws(() => parseModelArg('claude:opus@extreme'), /invalid effort/);
  assert.throws(() => parseModelArg('claude: '), /invalid model/);
});

test('selectCandidates skips paid candidates without allowPaid', () => {
  const tiers = loadTiers({ ...TIERS, small: [{ tool: 'claude', model: 'paid-model', paid: true }, { tool: 'claude', model: 'free' }] });
  const without = selectCandidates('small', tiers);
  assert.deepEqual(without.usable.map((c) => c.model), ['free']);
  assert.equal(without.skipped.length, 1);
  assert.match(without.skipped[0].reason, /paid model not allowed/);
  const withPaid = selectCandidates('small', tiers, { allowPaid: true });
  assert.deepEqual(withPaid.usable.map((c) => c.model), ['paid-model', 'free']);
  assert.equal(withPaid.skipped.length, 0);
});

test('selectCandidates returns a forced candidate as the only option', () => {
  const forced = parseModelArg('claude:opus@high');
  assert.deepEqual(selectCandidates('small', loadTiers(TIERS), { forced }), { usable: [forced], skipped: [] });
  assert.throws(() => selectCandidates('huge', loadTiers(TIERS)), /unknown tier size/);
});

test('formatCandidateLabel renders tool:model[@effort]', () => {
  assert.equal(formatCandidateLabel({ tool: 'claude', model: 'opus', effort: 'high' }), 'claude:opus@high');
  assert.equal(formatCandidateLabel({ tool: 'claude', model: 'haiku' }), 'claude:haiku');
});
