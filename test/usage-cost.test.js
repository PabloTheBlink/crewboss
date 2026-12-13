import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig, loadPrices } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { executeOperation } from '../src/operations.js';
import { teamOverview, teamView } from '../src/recurring.js';
import * as agy from '../src/runners/agy.js';
import * as claude from '../src/runners/claude.js';
import * as codex from '../src/runners/codex.js';
import * as opencode from '../src/runners/opencode.js';
import { startServer } from '../src/server.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, openStore, Store, storePath } from '../src/store.js';
import { computeCostUsd, formatUsageCost } from '../src/usage.js';
import { formatUsageCost as webFormatUsageCost, formatUsageCostCard } from '../web/schema.js';
import { fakeHttpServer, fakeLaunch, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

// ---- 1. Usage parsing per runner from fixtures, with NULL when absent -------------------

test('usage parsing per runner extracts tokens, cost, and actual model from fixtures and returns null when absent', () => {
  // claude JSON result (and stream-json)
  const claudeResult = claude.parseOutput([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c-1', model: 'claude-sonnet-4-6' }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: 'c-1',
      result: 'Done',
      total_cost_usd: 0.0425,
      usage: { input_tokens: 1200, output_tokens: 350, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 },
      modelUsage: { 'claude-sonnet-4-6-20250929': { inputTokens: 1200 } },
    }),
  ].join('\n'));
  assert.deepEqual(claudeResult.usage, { inputTokens: 1300, outputTokens: 350, cachedTokens: 400 });
  assert.equal(claudeResult.costUsd, 0.0425);
  assert.equal(claudeResult.actualModel, 'claude-sonnet-4-6-20250929');

  // claude cache creation tokens count toward input_tokens, never cached_tokens (cache reads only)
  const claudeCacheCreation = claude.parseOutput(JSON.stringify({
    type: 'result',
    subtype: 'success',
    session_id: 'c-2',
    result: 'Created cache',
    total_cost_usd: 0.41,
    usage: { input_tokens: 2, cache_creation_input_tokens: 108919, cache_read_input_tokens: 0, output_tokens: 25 },
  }));
  assert.deepEqual(claudeCacheCreation.usage, { inputTokens: 108921, outputTokens: 25, cachedTokens: 0 });

  // claude without usage -> NULLs
  const claudeEmpty = claude.parseOutput('plain text without usage');
  assert.equal(claudeEmpty.usage, null);
  assert.equal(claudeEmpty.costUsd, null);
  assert.equal(claudeEmpty.actualModel, null);

  // codex token_count events (cumulative total_token_usage; input_tokens is normalized to non-cached input)
  const codexTokenCount = codex.parseOutput([
    JSON.stringify({ type: 'thread.started', thread_id: 't-1', model: 'gpt-5-codex' }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 50 } } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2500, output_tokens: 600, cached_input_tokens: 1200 } } } }),
  ].join('\n'));
  assert.deepEqual(codexTokenCount.usage, { inputTokens: 1300, outputTokens: 600, cachedTokens: 1200 });
  assert.equal(codexTokenCount.costUsd, null);
  assert.equal(codexTokenCount.actualModel, 'gpt-5-codex');

  // codex turn.completed events (summed across turns; non-cached input = input_tokens - cached_input_tokens)
  const codexTurns = codex.parseOutput([
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 50 } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 25 } }),
  ].join('\n'));
  assert.deepEqual(codexTurns.usage, { inputTokens: 350, outputTokens: 75, cachedTokens: 150 });

  // codex without usage -> NULL
  assert.equal(codex.parseOutput('no json lines').usage, null);

  // opencode step_finish events (summed; cache.write counts toward inputTokens, cache.read toward cachedTokens)
  const ocParsed = opencode.parseOutput([
    JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'Hi' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', model: 'provider/m1', cost: 0.003, tokens: { input: 1000, output: 200, cache: { read: 300, write: 50 } } } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', model: 'provider/m1', cost: 0.002, tokens: { input: 500, output: 100, cache: { read: 100, write: 0 } } } }),
  ].join('\n'));
  assert.deepEqual(ocParsed.usage, { inputTokens: 1550, outputTokens: 300, cachedTokens: 400 });
  assert.equal(ocParsed.costUsd, 0.005);
  assert.equal(ocParsed.actualModel, 'provider/m1');
  assert.equal(opencode.parseOutput('plain output').usage, null);

  // agy stream-json fixture (real agy 1.5.30 output)
  const agyFixture = fs.readFileSync(new URL('./fixtures/agy-stream-sample.log', import.meta.url), 'utf8');
  const agyParsed = agy.parseOutput(agyFixture);
  assert.equal(agyParsed.answer.trim(), 'PINEAPPLE (`crewboss inbox` failed: command not found)');
  assert.equal(agyParsed.sessionId, '80df5c68-0c22-42be-97a6-7a2bb92462a3');
  assert.deepEqual(agyParsed.usage, { inputTokens: 13637, outputTokens: 658, cachedTokens: 8627 });
  assert.equal(agyParsed.costUsd, null);
  assert.equal(agyParsed.actualModel, 'gemini-4-neon-low');
  assert.equal(agyParsed.failed, false);
  assert.equal(agy.parseOutput('plain agy text').usage, null);
});

// ---- 2. Cost from CLI versus config prices, and config price validation -----------------

test('cost resolution prefers CLI cost, falls back to config prices, returns null when unknown, and validates config prices', () => {
  const prices = loadPrices({
    'claude:claude-sonnet-4-6': { input: 3, output: 15, cached: 0.3 },
    'codex:gpt-sol': { input: 2, output: 8 },
  });
  assert.deepEqual(prices['codex:gpt-sol'], { input: 2, output: 8, cached: 0 });

  // CLI cost takes precedence over price table.
  assert.equal(computeCostUsd({
    tool: 'claude',
    model: 'sonnet',
    actualModel: 'claude-sonnet-4-6',
    usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedTokens: 0 },
    cliCostUsd: 0.1234,
    prices,
  }), 0.1234);

  // Computed from config prices using actual_model first.
  assert.equal(computeCostUsd({
    tool: 'claude',
    model: 'sonnet',
    actualModel: 'claude-sonnet-4-6',
    usage: { inputTokens: 500_000, outputTokens: 100_000, cachedTokens: 1_000_000 },
    cliCostUsd: null,
    prices,
  }), 3.3); // 1.5 + 1.5 + 0.3

  // Falls back to candidate model (stripping tool: and @effort) when actual_model not in prices.
  assert.equal(computeCostUsd({
    tool: 'codex',
    model: 'codex:gpt-sol@high',
    actualModel: 'gpt-sol-2026-snapshot',
    usage: { inputTokens: 250_000, outputTokens: 125_000, cachedTokens: 0 },
    cliCostUsd: null,
    prices,
  }), 1.5); // 0.5 + 1.0

  // Missing price entry or missing tokens -> null (never guessed).
  assert.equal(computeCostUsd({
    tool: 'agy',
    model: 'pro',
    usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: null },
    prices,
  }), null);
  assert.equal(computeCostUsd({
    tool: 'codex',
    model: 'gpt-sol',
    usage: null,
    prices,
  }), null);

  // Config prices validation errors
  assert.throws(() => loadPrices([]), ConfigError);
  assert.throws(() => loadPrices({ 'badtool:m': { input: 1, output: 2 } }), ConfigError);
  assert.throws(() => loadPrices({ 'claude:': { input: 1, output: 2 } }), ConfigError);
  assert.throws(() => loadPrices({ 'no-colon': { input: 1, output: 2 } }), ConfigError);
  assert.throws(() => loadPrices({ 'claude:sonnet': { input: -1, output: 2 } }), ConfigError);
  assert.throws(() => loadPrices({ 'claude:sonnet': { input: 1 } }), ConfigError);
  assert.throws(() => loadPrices({ 'claude:sonnet': { input: 1, output: 2, cached: 'free' } }), ConfigError);
  assert.throws(() => loadPrices({ 'claude:sonnet': { input: 1, output: 2, extra: 3 } }), ConfigError);
});

test('runAgent stores CLI usage and computed price-table cost on the run, leaving unknown fields NULL', async () => {
  const ws = makeWorkspace({
    prices: { 'claude:sonnet': { input: 3, output: 15, cached: 0.3 } },
  });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  const launch1 = fakeLaunch({
    answer: 'Done',
    sessionId: 'sess-u1',
    usage: { inputTokens: 1_000_000, outputTokens: 200_000, cachedTokens: 500_000 },
    costUsd: null,
    actualModel: 'claude-sonnet-4-6',
  });
  assert.equal(await runAgent(config, 'dev', 'Work 1', { launch: launch1, store, stdout: sink(), stderr: sink() }), 0);

  const launch2 = fakeLaunch({ answer: 'No metrics' });
  assert.equal(await runAgent(config, 'dev', 'Work 2', { launch: launch2, store, stdout: sink(), stderr: sink() }), 0);

  const runs = store.listRuns({ kind: 'agent', limit: 10 });
  const r2 = runs[0];
  const r1 = runs[1];
  assert.equal(r1.input_tokens, 1_000_000);
  assert.equal(r1.output_tokens, 200_000);
  assert.equal(r1.cached_tokens, 500_000);
  assert.equal(r1.cost_usd, 6.15); // 3.0 + 3.0 + 0.15
  assert.equal(r1.actual_model, 'claude-sonnet-4-6');

  assert.equal(r2.input_tokens, null);
  assert.equal(r2.output_tokens, null);
  assert.equal(r2.cached_tokens, null);
  assert.equal(r2.cost_usd, null);
  assert.equal(r2.actual_model, null);
  store.close();
});

// ---- 3. `usage_summary` grouping, `status.usage_today`, and team accumulated usage ------

test('usage_summary groups by tool, model, member, team, and persona; status reports today totals; team rounds accumulate child usage', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const nowIso = '2026-12-13T14:00:00.000Z';
  const nowMs = Date.parse(nowIso);

  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    clock: () => nowMs,
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const alpha = store.createTeam({ name: 'Alpha', lead: 'Alice', lead_role: 'dev' }, nowIso);
  const bob = store.createMember({ name: 'Bob', team_id: alpha.id, role: 'dev' }, nowIso);
  const beta = store.createTeam({ name: 'Beta', lead: 'Cara', lead_role: 'dev' }, nowIso);

  // Yesterday run (excluded by since=2026-12-13 and status.usage_today)
  const yest = store.startRun({ kind: 'agent', name: 'dev', startedAt: '2026-12-12T10:00:00.000Z' });
  store.finishRun(yest, { status: 'ok', tool: 'claude', model: 'haiku', actualModel: 'claude-haiku-4', inputTokens: 100, outputTokens: 50, cachedTokens: 0, costUsd: 0.01, endedAt: '2026-12-12T10:01:00.000Z' });

  // Dry run today (must be excluded from all totals)
  const dry = store.startRun({ kind: 'agent', name: 'dev', dryRun: true, startedAt: '2026-12-13T11:00:00.000Z' });
  store.finishRun(dry, { status: 'ok', tool: 'claude', model: 'sonnet', inputTokens: 999999, outputTokens: 999999, costUsd: 99, endedAt: '2026-12-13T11:00:01.000Z' });

  // Team Alpha round + delegated child agent run during that team round
  const teamRun = store.startRun({ kind: 'team', teamId: alpha.id, memberId: alpha.lead.id, name: 'Alpha', startedAt: '2026-12-13T12:00:00.000Z' });
  const childRun = store.startRun({ kind: 'agent', name: 'dev', notify: `run:${teamRun}`, startedAt: '2026-12-13T12:01:00.000Z' });
  store.finishRun(childRun, { status: 'ok', tool: 'codex', model: 'gpt-sol', actualModel: 'gpt-5-codex', inputTokens: 2000, outputTokens: 500, cachedTokens: 400, costUsd: 0.02, endedAt: '2026-12-13T12:02:00.000Z' });
  store.finishRun(teamRun, { status: 'ok', tool: 'claude', model: 'sonnet', actualModel: 'claude-sonnet-4-6', inputTokens: 1000, outputTokens: 300, cachedTokens: 100, costUsd: 0.03, endedAt: '2026-12-13T12:05:00.000Z' });

  // Member Bob shift on Alpha
  const bobRun = store.startRun({ kind: 'member', memberId: bob.id, name: 'Bob', startedAt: '2026-12-13T13:00:00.000Z' });
  store.finishRun(bobRun, { status: 'ok', tool: 'opencode', model: 'p/m', actualModel: 'p/m', inputTokens: 500, outputTokens: 100, cachedTokens: 50, costUsd: 0.005, endedAt: '2026-12-13T13:01:00.000Z' });

  // Team Beta round
  const betaRun = store.startRun({ kind: 'team', teamId: beta.id, memberId: beta.lead.id, name: 'Beta', startedAt: '2026-12-13T13:30:00.000Z' });
  store.finishRun(betaRun, { status: 'ok', tool: 'claude', model: 'sonnet', actualModel: 'claude-sonnet-4-6', inputTokens: 400, outputTokens: 100, cachedTokens: 0, costUsd: 0.015, endedAt: '2026-12-13T13:31:00.000Z' });

  // 1. Grouping by tool (bounded to 2026-12-13)
  const { token } = seedOwner(store);
  const byTool = await srv.server.dispatch('GET', '/api/usage?since=2026-12-13T00:00:00Z&until=2026-12-13T23:59:59Z&group_by=tool', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(byTool.status, 200);
  assert.deepEqual(byTool.json.totals, {
    runs: 4, input_tokens: 3900, output_tokens: 1000, cached_tokens: 550, cost_usd: 0.07, known_cost_runs: 4, unknown_cost_runs: 0,
  });
  assert.deepEqual(byTool.json.groups.map((g) => [g.key, g.runs, g.cost_usd]), [
    ['claude', 2, 0.045],
    ['codex', 1, 0.02],
    ['opencode', 1, 0.005],
  ]);

  // 2. Grouping by model
  const byModel = executeOperation('usage_summary', { since: '2026-12-13T00:00:00Z', group_by: 'model' }, { config, store });
  assert.deepEqual(byModel.groups.map((g) => [g.key, g.input_tokens]), [
    ['claude-sonnet-4-6', 1400],
    ['gpt-5-codex', 2000],
    ['p/m', 500],
  ]);

  // 3. Grouping by member
  const byMember = executeOperation('usage_summary', { since: '2026-12-13T00:00:00Z', group_by: 'member' }, { config, store });
  assert.ok(byMember.groups.some((g) => g.label === 'Alice' && g.cost_usd === 0.03));
  assert.ok(byMember.groups.some((g) => g.label === 'Bob' && g.cost_usd === 0.005));
  assert.ok(byMember.groups.some((g) => g.label === 'Cara' && g.cost_usd === 0.015));

  // 4. Grouping by team
  const byTeam = executeOperation('usage_summary', { since: '2026-12-13T00:00:00Z', group_by: 'team' }, { config, store });
  assert.ok(byTeam.groups.some((g) => g.label === 'Alpha' && g.runs === 2 && g.cost_usd === 0.035));
  assert.ok(byTeam.groups.some((g) => g.label === 'Beta' && g.runs === 1 && g.cost_usd === 0.015));

  // 5. Grouping by persona
  const byPersona = executeOperation('usage_summary', { since: '2026-12-13T00:00:00Z', group_by: 'persona' }, { config, store });
  assert.deepEqual(byPersona.groups, [{
    key: 'dev', label: 'dev', runs: 4, input_tokens: 3900, output_tokens: 1000, cached_tokens: 550, cost_usd: 0.07, known_cost_runs: 4, unknown_cost_runs: 0,
  }]);

  // 6. Team round accumulated usage (sum of own run + delegated child run, without duplicating stored columns)
  const shownTeamRun = await srv.server.dispatch('GET', `/api/runs/${teamRun}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(shownTeamRun.status, 200);
  assert.equal(shownTeamRun.json.cost_usd, 0.03); // own stored cost untouched
  assert.deepEqual(shownTeamRun.json.accumulated_usage, {
    runs: 2,
    input_tokens: 3000,
    output_tokens: 800,
    cached_tokens: 500,
    cost_usd: 0.05,
    known_cost_runs: 2,
    unknown_cost_runs: 0,
  });

  // teamView and teamOverview expose accumulated team usage
  assert.equal(teamView(store, alpha.id).usage.cost_usd, 0.035);
  assert.equal(teamOverview(store, config, alpha.id, { now: new Date(nowMs) }).usage_today.cost_usd, 0.035);

  // 7. `status` exposes today's totals
  const statusRes = await srv.server.dispatch('GET', '/api/status', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(statusRes.status, 200);
  assert.deepEqual(statusRes.json.usage_today, {
    runs: 4, input_tokens: 3900, output_tokens: 1000, cached_tokens: 550, cost_usd: 0.07, known_cost_runs: 4, unknown_cost_runs: 0,
  });

  // 8. CLI `usage summary` works in text and JSON
  const cliOut = sink();
  const code = await main(['--config', ws.configPath, 'usage', 'summary', '--group-by', 'tool'], {
    env: {}, store, stdout: cliOut, stderr: sink(),
  });
  assert.equal(code, 0);
  assert.match(cliOut.text(), /Usage summary:/);
  assert.match(cliOut.text(), /By tool:/);
});

// ---- 3b. Unknown cost is never printed as $0.0000 in CLI, JSON, or panel ----------------

test('usage summary, status, JSON, CLI, and web formatters distinguish known and unknown cost and never print $0 for unknown', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // 2 claude runs with known cost ($0.45 total)
  for (const [at, cost] of [['2026-12-13T10:00:00.000Z', 0.25], ['2026-12-13T10:05:00.000Z', 0.20]]) {
    const id = store.startRun({ kind: 'agent', name: 'dev', startedAt: at });
    store.finishRun(id, { status: 'ok', tool: 'claude', model: 'sonnet', inputTokens: 1000, outputTokens: 200, cachedTokens: 50, costUsd: cost, endedAt: at });
  }
  // 3 agy runs and 3 codex runs with unknown cost (NULL, no prices configured)
  for (let i = 0; i < 3; i += 1) {
    const at = `2026-12-13T11:0${i}:00.000Z`;
    const idA = store.startRun({ kind: 'agent', name: 'dev', startedAt: at });
    store.finishRun(idA, { status: 'ok', tool: 'agy', model: 'pro', inputTokens: 500, outputTokens: 100, cachedTokens: 0, costUsd: null, endedAt: at });
    const idC = store.startRun({ kind: 'agent', name: 'dev', startedAt: at });
    store.finishRun(idC, { status: 'ok', tool: 'codex', model: 'gpt-sol', inputTokens: 800, outputTokens: 150, cachedTokens: 200, costUsd: null, endedAt: at });
  }

  // JSON totals & grouped breakdown
  const summary = executeOperation('usage_summary', { group_by: 'tool' }, { config, store });
  assert.deepEqual(summary.totals, {
    runs: 8,
    input_tokens: 5900,
    output_tokens: 1150,
    cached_tokens: 700,
    cost_usd: 0.45,
    known_cost_runs: 2,
    unknown_cost_runs: 6,
  });
  const byKey = new Map(summary.groups.map((g) => [g.key, g]));
  assert.equal(byKey.get('claude').cost_usd, 0.45);
  assert.equal(byKey.get('claude').known_cost_runs, 2);
  assert.equal(byKey.get('claude').unknown_cost_runs, 0);
  assert.equal(byKey.get('agy').cost_usd, null);
  assert.equal(byKey.get('agy').known_cost_runs, 0);
  assert.equal(byKey.get('agy').unknown_cost_runs, 3);
  assert.equal(byKey.get('codex').cost_usd, null);
  assert.equal(byKey.get('codex').known_cost_runs, 0);
  assert.equal(byKey.get('codex').unknown_cost_runs, 3);

  // CLI `usage summary --group-by tool` must show known + unknown count and NEVER `$0.0000`
  const cliOut = sink();
  const code = await main(['--config', ws.configPath, 'usage', 'summary', '--group-by', 'tool'], {
    env: {}, store, stdout: cliOut, stderr: sink(),
  });
  assert.equal(code, 0);
  const text = cliOut.text();
  assert.match(text, /cost: \$0\.4500 \(\+6 runs without price\)/);
  assert.match(text, /claude: 2 runs, .*cost=\$0\.4500\b/);
  assert.match(text, /agy: 3 runs, .*cost=unknown \(3 runs without price\)/);
  assert.match(text, /codex: 3 runs, .*cost=unknown \(3 runs without price\)/);
  assert.doesNotMatch(text, /\$0\.0000/);

  // All-unknown range: cost_usd is null and CLI prints unknown (never $0)
  const unknownOnly = sink();
  assert.equal(await main(['--config', ws.configPath, 'usage', 'summary', '--since', '2026-12-13T11:00:00Z'], {
    env: {}, store, stdout: unknownOnly, stderr: sink(),
  }), 0);
  assert.match(unknownOnly.text(), /cost: unknown \(6 runs without price\)/);
  assert.doesNotMatch(unknownOnly.text(), /\$0/);

  // Genuine known $0 cost (e.g. free priced model) stays $0.0000 with unknown_cost_runs = 0
  const freeId = store.startRun({ kind: 'agent', name: 'dev', startedAt: '2026-12-14T10:00:00.000Z' });
  store.finishRun(freeId, { status: 'ok', tool: 'opencode', model: 'free', inputTokens: 100, outputTokens: 20, cachedTokens: 0, costUsd: 0, endedAt: '2026-12-14T10:00:01.000Z' });
  const freeSummary = executeOperation('usage_summary', { since: '2026-12-14T00:00:00Z' }, { config, store });
  assert.equal(freeSummary.totals.cost_usd, 0);
  assert.equal(freeSummary.totals.known_cost_runs, 1);
  assert.equal(freeSummary.totals.unknown_cost_runs, 0);
  assert.equal(formatUsageCost(freeSummary.totals), '$0.0000');

  // Panel formatters (`web/schema.js`) match CLI semantics and never render $0 for unknown
  assert.equal(webFormatUsageCost({ cost_usd: 0.45, unknown_cost_runs: 6 }), '$0.4500 (+6 runs without price)');
  assert.equal(webFormatUsageCost({ cost_usd: null, unknown_cost_runs: 3 }), 'unknown (3 runs without price)');
  assert.equal(webFormatUsageCost({ cost_usd: null, unknown_cost_runs: 1 }), 'unknown (1 run without price)');
  assert.equal(webFormatUsageCost({ cost_usd: null, unknown_cost_runs: 0 }), '—');
  assert.equal(webFormatUsageCost({ cost_usd: 0, unknown_cost_runs: 0 }), '$0.0000');
  assert.deepEqual(formatUsageCostCard({ cost_usd: 0.45, unknown_cost_runs: 6 }), { value: '$0.4500', note: '+6 runs without price' });
  assert.deepEqual(formatUsageCostCard({ cost_usd: null, unknown_cost_runs: 3 }), { value: 'unknown', note: '3 runs without price' });
  assert.deepEqual(formatUsageCostCard({ cost_usd: null, unknown_cost_runs: 0 }), { value: '—', note: '' });
  store.close();
});

// ---- 4. Migrations up from current schema (v33 -> v36) ----------------------------------

test('migrations 34, 35, and 36 upgrade a v33 database cleanly and preserve existing runs with NULL session/usage/pgid columns', () => {
  const root = tmpDir();
  const v33 = new Store(storePath(root), { migrations: MIGRATIONS.slice(0, 33) });
  assert.equal(v33.version, 33);
  const runId = v33.startRun({ kind: 'agent', name: 'dev' });
  v33.finishRun(runId, { status: 'ok', tool: 'claude', model: 'sonnet', exitCode: 0, summary: 'Pre-upgrade run' });
  v33.close();

  const upgraded = openStore(root);
  assert.equal(upgraded.version, LATEST_SCHEMA_VERSION);
  assert.ok(upgraded.version >= 36);

  const cols = upgraded.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
  for (const col of ['session_id', 'input_tokens', 'output_tokens', 'cached_tokens', 'cost_usd', 'actual_model', 'runner_pgid']) {
    assert.ok(cols.includes(col), `expected runs.${col}`);
  }

  const run = upgraded.getRun(runId);
  assert.equal(run.summary, 'Pre-upgrade run');
  assert.equal(run.session_id, null);
  assert.equal(run.input_tokens, null);
  assert.equal(run.output_tokens, null);
  assert.equal(run.cached_tokens, null);
  assert.equal(run.cost_usd, null);
  assert.equal(run.actual_model, null);
  assert.equal(run.runner_pgid, null);
  upgraded.close();
});
