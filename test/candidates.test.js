import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatCandidateLabel, parseModelArg, selectCandidates } from '../src/candidates.js';
import { loadTiers } from '../src/config.js';
import { MIXED_TIERS, TIERS } from './helpers.js';

test('tiers with every CLI validate', () => {
  const tiers = loadTiers(MIXED_TIERS);
  assert.equal(tiers.small.length, 3);
  assert.equal(tiers.large[0].model, 'gpt-sol');
});

test('parseModelArg parses tool:model@effort for every CLI', () => {
  assert.deepEqual(parseModelArg('claude:opus@high'), { tool: 'claude', model: 'opus', effort: 'high', paid: false });
  assert.deepEqual(parseModelArg('codex:gpt-sol@high'), { tool: 'codex', model: 'gpt-sol', effort: 'high', paid: false });
  assert.deepEqual(parseModelArg('opencode:opencode-go/beam-free'), { tool: 'opencode', model: 'opencode-go/beam-free', paid: false });
});

test('parseModelArg rejects bad format, unknown tool, bad effort and empty model', () => {
  assert.throws(() => parseModelArg('opus'), /expected <tool>:<model>/);
  assert.throws(() => parseModelArg('nope:model'), /invalid tool/);
  assert.throws(() => parseModelArg('claude:opus@extreme'), /invalid effort/);
  assert.throws(() => parseModelArg('claude: '), /invalid model/);
});

test('selectCandidates skips paid candidates without allowPaid', async () => {
  const tiers = loadTiers({ ...TIERS, small: [{ tool: 'codex', model: 'paid-model', paid: true }, { tool: 'opencode', model: 'free' }] });
  const without = await selectCandidates('small', tiers);
  assert.deepEqual(without.usable.map((c) => c.model), ['free']);
  assert.equal(without.skipped.length, 1);
  assert.match(without.skipped[0].reason, /paid model not allowed/);
  const withPaid = await selectCandidates('small', tiers, { allowPaid: true });
  assert.deepEqual(withPaid.usable.map((c) => c.model), ['paid-model', 'free']);
  assert.equal(withPaid.skipped.length, 0);
});

test('selectCandidates picks the cheapest candidates with quota left', async () => {
  const quota = async (candidate) => (candidate.tool === 'agy' ? '5h 95%' : null);
  const { usable, skipped } = await selectCandidates('medium', loadTiers(MIXED_TIERS), { quota });
  assert.deepEqual(usable.map((c) => c.tool), ['codex', 'opencode']);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, 'quota limit exceeded: 5h 95%');
});

test('a failing quota plugin skips the candidate with its reason', async () => {
  const quota = async () => { throw new Error("plugin 'q' exited 2"); };
  const { usable, skipped } = await selectCandidates('small', loadTiers(MIXED_TIERS), { quota });
  assert.equal(usable.length, 0);
  assert.equal(skipped.length, 3);
  assert.match(skipped[0].reason, /^quota check failed: plugin 'q' exited 2/);
});

test('a forced model is used and only warns about quota', async () => {
  const forced = parseModelArg('codex:gpt-sol@high');
  const warnings = [];
  const result = await selectCandidates('small', loadTiers(MIXED_TIERS), {
    forced, quota: async () => '5h 92%', warn: (m) => warnings.push(m),
  });
  assert.deepEqual(result, { usable: [forced], skipped: [] });
  assert.deepEqual(warnings, ['warning: quota limit exceeded: 5h 92% for codex:gpt-sol@high']);
  await assert.rejects(selectCandidates('huge', loadTiers(TIERS)), /unknown tier size/);
});

test('formatCandidateLabel renders tool:model[@effort]', () => {
  assert.equal(formatCandidateLabel({ tool: 'claude', model: 'opus', effort: 'high' }), 'claude:opus@high');
  assert.equal(formatCandidateLabel({ tool: 'claude', model: 'haiku' }), 'claude:haiku');
});
