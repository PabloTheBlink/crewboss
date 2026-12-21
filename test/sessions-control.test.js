import assert from 'node:assert/strict';
import { spawn as realSpawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { executeOperation } from '../src/operations.js';
import { stopProcessGroup } from '../src/process.js';
import { runRecurringTask } from '../src/round.js';
import { buildCommand, getRunner, launch } from '../src/runners/index.js';
import * as agy from '../src/runners/agy.js';
import * as claude from '../src/runners/claude.js';
import * as codex from '../src/runners/codex.js';
import * as opencode from '../src/runners/opencode.js';
import { startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import { startEventStream, STREAM_OUTPUT_THROTTLE_MS, STREAM_POLL_INTERVAL_MS } from '../src/stream.js';
import { answerWith, cleanTestEnv, fakeHttpServer, fakeLaunch, fakeSpawn, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

const CREWBOSS_BIN = fileURLToPath(new URL('../bin/crewboss.js', import.meta.url));
const SUBPROCESS_AVAILABLE = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).error?.code !== 'EPERM';

const RUN_DIR = '/run';
const WORK_DIR = '/work';

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    const frame = { id: null, event: null, data: null, comment: null };
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) frame.comment = line.slice(1).trim();
      else if (line.startsWith('id:')) frame.id = line.slice(3).trim();
      else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
      else if (line.startsWith('data:')) frame.data = JSON.parse(line.slice(5).trim());
    }
    frames.push(frame);
  }
  return frames;
}

// ---- 1. Per-runner command building for new and resumed sessions ------------------------

test('per-runner command building for new and resumed sessions covers claude, codex, opencode, and agy', () => {
  // claude: --session-id for new, --resume for resumed
  const claudeNew = claude.buildStartCommand({ tool: 'claude', model: 'sonnet' }, 'Hello', {
    mode: 'write', session: { id: 'uuid-1', resume: false },
  });
  assert.equal(claudeNew[claudeNew.indexOf('--session-id') + 1], 'uuid-1');
  assert.ok(!claudeNew.includes('--resume'));
  const claudeResumed = buildCommand({ tool: 'claude', model: 'sonnet' }, 'Continue', {
    mode: 'read', session: { id: 'uuid-1', resume: true },
  });
  assert.equal(claudeResumed[claudeResumed.indexOf('--resume') + 1], 'uuid-1');
  assert.ok(!claudeResumed.includes('--session-id'));
  assert.throws(() => claude.buildResumeCommand({ tool: 'claude', model: 'sonnet' }, 'x', { mode: 'read' }), /requires session\.id/);

  // codex: codex exec --json for new, codex exec ... resume --json ... <id> <prompt> for resumed
  const codexNew = codex.buildStartCommand({ tool: 'codex', model: 'gpt-sol', effort: 'high' }, 'Hello', {
    runDir: RUN_DIR, workDir: WORK_DIR, storeDir: '/work/.crewboss', mode: 'write',
  });
  assert.deepEqual(codexNew.slice(0, 2), ['codex', 'exec']);
  assert.ok(!codexNew.includes('resume'));
  assert.ok(codexNew.includes('--json'));

  const codexResumed = buildCommand({ tool: 'codex', model: 'gpt-sol', effort: 'high' }, 'Follow up', {
    runDir: RUN_DIR, workDir: WORK_DIR, storeDir: '/work/.crewboss', mode: 'write',
    session: { id: '0194-thread-abc', resume: true },
  });
  assert.ok(codexResumed.includes('resume'));
  assert.ok(codexResumed.includes('--json'));
  assert.deepEqual(codexResumed.slice(-4), ['-o', path.join(RUN_DIR, 'answer.md'), '0194-thread-abc', 'Follow up']);
  assert.throws(() => codex.buildResumeCommand({ tool: 'codex', model: 'gpt-sol' }, 'x', { runDir: RUN_DIR, workDir: WORK_DIR, mode: 'read' }), /requires session\.id/);

  // opencode: --format json, --session <id> on start/resume, --continue when resuming without id
  const ocNew = opencode.buildStartCommand({ tool: 'opencode', model: 'p/m' }, 'Hello', { mode: 'write' });
  assert.ok(ocNew.includes('--format') && ocNew.includes('json'));
  assert.ok(!ocNew.includes('--session') && !ocNew.includes('--continue'));

  const ocResumedId = buildCommand({ tool: 'opencode', model: 'p/m' }, 'Continue', {
    mode: 'read', attachment: '/tmp/a.txt', session: { id: 'ses_abc123', resume: true },
  });
  assert.equal(ocResumedId[ocResumedId.indexOf('--session') + 1], 'ses_abc123');
  assert.deepEqual(ocResumedId.slice(-3), ['Continue', '-f', '/tmp/a.txt']);

  const ocResumedContinue = opencode.buildResumeCommand({ tool: 'opencode', model: 'p/m' }, 'Continue', {
    mode: 'write', session: { id: null, resume: true },
  });
  assert.ok(ocResumedContinue.includes('--continue'));

  // agy: --output-format stream-json, --resume <id> for resumed
  const agyNew = agy.buildStartCommand({ tool: 'agy', model: 'pro', effort: 'medium' }, 'Hello', { mode: 'read' });
  assert.ok(agyNew.includes('--output-format') && agyNew.includes('stream-json'));
  assert.ok(!agyNew.includes('--resume'));

  const agyResumedWrite = buildCommand({ tool: 'agy', model: 'pro', effort: 'medium' }, 'Next', {
    mode: 'write', session: { id: 'conv-77', resume: true },
  });
  assert.equal(agyResumedWrite[agyResumedWrite.indexOf('--resume') + 1], 'conv-77');
  assert.ok(agyResumedWrite.includes('-p=Next'));

  const agyResumedRead = agy.buildResumeCommand({ tool: 'agy', model: 'pro' }, 'Next', {
    mode: 'read', session: { id: 'conv-77', resume: true },
  });
  assert.equal(agyResumedRead[agyResumedRead.indexOf('--resume') + 1], 'conv-77');
  assert.throws(() => agy.buildResumeCommand({ tool: 'agy', model: 'pro' }, 'x', { mode: 'read' }), /requires session\.id/);
});

// ---- 2. Session-ID capture per runner from fixture outputs + live log streaming ---------

test('session-id capture per runner parses fixture outputs and streams live to agent.log', async () => {
  // claude stream-json fixture
  const claudeFixture = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1', model: 'claude-sonnet-4-6' }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Working...' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-sess-1', result: 'Claude final answer', total_cost_usd: 0.015, usage: { input_tokens: 100, output_tokens: 40 } }),
  ].join('\n') + '\n';
  const claudeRunDir = tmpDir();
  const seenClaude = [];
  const claudeRes = await launch({ tool: 'claude', model: 'sonnet' }, 'Prompt', claudeRunDir, tmpDir(), {
    spawn: fakeSpawn({ stdout: claudeFixture }),
    which: () => '/bin/claude',
    onSessionId: (sid) => seenClaude.push(sid),
  });
  assert.equal(claudeRes.sessionId, 'claude-sess-1');
  assert.deepEqual(seenClaude, ['claude-sess-1']);
  assert.equal(fs.readFileSync(path.join(claudeRunDir, 'answer.md'), 'utf8'), 'Claude final answer');

  // codex JSONL fixture (thread.started + rollout file fallback)
  const codexFixture = [
    JSON.stringify({ type: 'thread.started', thread_id: '0194b7d2-1111-7000-8000-000000000001' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 90 } }),
  ].join('\n') + '\n';
  const codexRunDir = tmpDir();
  const seenCodex = [];
  const codexRes = await launch({ tool: 'codex', model: 'gpt-sol' }, 'Prompt', codexRunDir, tmpDir(), {
    spawn: fakeSpawn({ stdout: codexFixture }),
    which: () => '/bin/codex',
    onSessionId: (sid) => seenCodex.push(sid),
  });
  assert.equal(codexRes.sessionId, '0194b7d2-1111-7000-8000-000000000001');
  assert.deepEqual(seenCodex, ['0194b7d2-1111-7000-8000-000000000001']);
  // Session file path fallback
  const codexFileParsed = codex.parseOutput('', { logText: 'Saved session: /home/u/.codex/sessions/rollout-2026-12-13-12345678-1234-1234-1234-1234567890ab.jsonl\n' });
  assert.equal(codexFileParsed.sessionId, '12345678-1234-1234-1234-1234567890ab');

  // opencode JSON fixture
  const opencodeFixture = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_open_42' }),
    JSON.stringify({ type: 'text', sessionID: 'ses_open_42', part: { type: 'text', text: 'OpenCode ' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_open_42', part: { type: 'text', text: 'answer!' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_open_42', part: { type: 'step-finish', cost: 0.002, tokens: { input: 200, output: 50, cache: { read: 80, write: 20 } } } }),
  ].join('\n') + '\n';
  const ocRunDir = tmpDir();
  const ocRes = await launch({ tool: 'opencode', model: 'p/m' }, 'Prompt', ocRunDir, tmpDir(), {
    spawn: fakeSpawn({ stdout: opencodeFixture }),
    which: () => '/bin/opencode',
  });
  assert.equal(ocRes.sessionId, 'ses_open_42');
  assert.equal(fs.readFileSync(path.join(ocRunDir, 'answer.md'), 'utf8'), 'OpenCode answer!');

  // agy stream-json fixture (real agy 1.5.30 output)
  const agyFixture = fs.readFileSync(new URL('./fixtures/agy-stream-sample.log', import.meta.url), 'utf8');
  const agyRunDir = tmpDir();
  const seenAgy = [];
  const agyRes = await launch({ tool: 'agy', model: 'gemini-4-neon-low' }, 'Prompt', agyRunDir, tmpDir(), {
    spawn: fakeSpawn({ stdout: agyFixture }),
    which: () => '/bin/agy',
    onSessionId: (sid) => seenAgy.push(sid),
  });
  assert.equal(agyRes.returncode, 0);
  assert.equal(agyRes.sessionId, '80df5c68-0c22-42be-97a6-7a2bb92462a3');
  assert.deepEqual(seenAgy, ['80df5c68-0c22-42be-97a6-7a2bb92462a3']);
  assert.equal(agyRes.actualModel, 'gemini-4-neon-low');
  assert.deepEqual(agyRes.usage, { inputTokens: 13637, outputTokens: 658, cachedTokens: 8627 });
  assert.equal(
    fs.readFileSync(path.join(agyRunDir, 'answer.md'), 'utf8').trim(),
    'PINEAPPLE (`crewboss inbox` failed: command not found)',
  );
});

test('agy runner streams lines live to agent.log, falls back to last agent_response text_delta, and fails on non-SUCCESS status', async () => {
  const fixture = fs.readFileSync(new URL('./fixtures/agy-stream-sample.log', import.meta.url), 'utf8');
  const fixtureLines = fixture.trimEnd().split('\n');

  // 1. Live streaming: lines written to agent.log as produced while agy is still running.
  const liveRunDir = tmpDir();
  const child = new EventEmitter();
  child.pid = 7778;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const liveSeen = [];
  const done = launch({ tool: 'agy', model: 'gemini-4-neon-low' }, 'Prompt', liveRunDir, tmpDir(), {
    mode: 'read',
    spawn: () => child,
    which: () => '/bin/agy',
    onSessionId: (sid) => liveSeen.push(sid),
  });

  // Stream init + first step_update before process exits (skipping fixture line 0 which is the crewboss note).
  child.stdout.write(`${fixtureLines[1]}\n`);
  child.stdout.write(`${fixtureLines[2]}\n`);
  await new Promise((r) => setImmediate(r));
  const midLog = fs.readFileSync(path.join(liveRunDir, 'agent.log'), 'utf8');
  assert.match(midLog, /"event":"init"/);
  assert.match(midLog, /"step_type":"user_input"/);
  assert.deepEqual(liveSeen, ['80df5c68-0c22-42be-97a6-7a2bb92462a3']);

  // Stream remaining lines and finish.
  for (const line of fixtureLines.slice(3)) {
    child.stdout.write(`${line}\n`);
  }
  child.stdout.end();
  child.stderr.end();
  child.emit('close', 0, null);

  const liveRes = await done;
  assert.equal(liveRes.returncode, 0);
  assert.equal(liveRes.sessionId, '80df5c68-0c22-42be-97a6-7a2bb92462a3');
  assert.deepEqual(liveRes.usage, { inputTokens: 13637, outputTokens: 658, cachedTokens: 8627 });
  assert.equal(
    fs.readFileSync(path.join(liveRunDir, 'answer.md'), 'utf8').trim(),
    'PINEAPPLE (`crewboss inbox` failed: command not found)',
  );

  // 2. Fallback when no result event exists: concatenates text_delta of the last agent_response step.
  const withoutResult = fixtureLines.slice(0, -1).join('\n') + '\n';
  const fallbackParsed = agy.parseOutput(withoutResult);
  assert.equal(fallbackParsed.answer.trim(), 'PINEAPPLE (`crewboss inbox` failed: command not found)');
  assert.equal(fallbackParsed.sessionId, '80df5c68-0c22-42be-97a6-7a2bb92462a3');
  assert.equal(fallbackParsed.actualModel, 'gemini-4-neon-low');
  assert.equal(fallbackParsed.usage, null);
  assert.equal(fallbackParsed.failed, false);

  const multiStep = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-multi', init: { model: 'gemini-4-neon-low' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-multi', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Let me check...' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-multi', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-multi', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Final ' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-multi', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'answer' } }),
  ].join('\n');
  assert.equal(agy.parseOutput(multiStep).answer, 'Final answer');

  // 3. Non-SUCCESS result status marks the run as failed even when CLI exits 0.
  const failedOutput = [
    fixtureLines[1],
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '80df5c68-0c22-42be-97a6-7a2bb92462a3',
        status: 'ERROR',
        response: 'model error',
        usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 110 },
      },
    }),
  ].join('\n') + '\n';
  const failedParsed = agy.parseOutput(failedOutput);
  assert.equal(failedParsed.failed, true);
  assert.deepEqual(failedParsed.usage, { inputTokens: 100, outputTokens: 15, cachedTokens: 0 });
  const failedRunDir = tmpDir();
  const failedRes = await launch({ tool: 'agy', model: 'gemini-4-neon-low' }, 'Prompt', failedRunDir, tmpDir(), {
    spawn: fakeSpawn({ stdout: failedOutput, code: 0 }),
    which: () => '/bin/agy',
  });
  assert.equal(failedRes.returncode, 1);
});

test('launch streams stdout and stderr to agent.log while the child is still running (no buffering until exit)', async () => {
  const runDir = tmpDir();
  const child = new EventEmitter();
  child.pid = 7777;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const spawn = () => child;

  const done = launch({ tool: 'claude', model: 'sonnet' }, 'Prompt', runDir, tmpDir(), {
    spawn,
    which: () => '/bin/claude',
  });

  // Emit first chunk before the process exits and assert agent.log already contains it.
  child.stdout.write(`${JSON.stringify({ type: 'system', session_id: 'live-1' })}\n`);
  child.stderr.write('step 1 running\n');
  await new Promise((r) => setImmediate(r));
  const midLog = fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8');
  assert.match(midLog, /"session_id":"live-1"/);
  assert.match(midLog, /step 1 running/);

  // Finish the run.
  child.stdout.write(`${JSON.stringify({ type: 'result', session_id: 'live-1', result: 'All done' })}\n`);
  child.stdout.end();
  child.stderr.end();
  child.emit('close', 0, null);

  const res = await done;
  assert.equal(res.returncode, 0);
  assert.equal(res.sessionId, 'live-1');
  assert.equal(fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8'), 'All done');
});

test('recurring task rounds resume sessions on non-claude runners (codex) without special cases', async () => {
  const T0 = Date.parse('2026-12-13T10:00:00.000Z');
  const ws = makeWorkspace({
    tiers: {
      small: [{ tool: 'codex', model: 'gpt-luna' }],
      medium: [{ tool: 'codex', model: 'gpt-luna' }],
      large: [{ tool: 'codex', model: 'gpt-sol' }],
    },
  });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const member = store.createMember({ name: 'Worker' }, new Date(T0).toISOString());
  const task = store.createTask({ title: 'Audit', goal: 'Check repo', recurrence: 'adaptive', member_id: member.id }, { now: new Date(T0).toISOString() });

  const calls = [];
  const launcher = async (candidate, prompt, runDir, _workDir, opts) => {
    calls.push({ candidate, opts });
    const answer = answerWith({ summary: 'OK', actions: [], next_check_in_minutes: 60, status: 'active', memory: [], findings: [] });
    fs.writeFileSync(path.join(runDir, 'answer.md'), answer);
    return { returncode: 0, duration: 1, sessionId: opts.session?.resume ? opts.session.id : 'codex-thread-99' };
  };

  assert.equal(await runRecurringTask(config, task, { store, clock: () => T0, launch: launcher, stdout: sink(), stderr: sink() }), 0);
  assert.equal(calls[0].opts.session.resume, false);
  assert.equal(calls[0].opts.session.id, null);
  assert.equal(store.getTask(task.id).session_id, 'codex-thread-99');
  assert.equal(store.listRuns({ kind: 'task', taskId: task.id })[0].session_id, 'codex-thread-99');

  assert.equal(await runRecurringTask(config, store.getTask(task.id), { store, clock: () => T0 + 30 * 60_000, launch: launcher, stdout: sink(), stderr: sink() }), 0);
  assert.equal(calls[1].opts.session.resume, true);
  assert.equal(calls[1].opts.session.id, 'codex-thread-99');
  store.close();
});

// ---- 3. `say` to a finished run resumes the same session (fake runner) ------------------

test('say to a finished run resumes the same session end-to-end with a fake runner', async () => {
  const ws = makeWorkspace({
    tiers: {
      small: [{ tool: 'codex', model: 'gpt-luna' }],
      medium: [{ tool: 'codex', model: 'gpt-luna' }],
      large: [{ tool: 'codex', model: 'gpt-sol' }],
    },
  });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // 1. Run an initial agent run that captures a session_id on the run record.
  const firstLaunch = fakeLaunch({ answer: 'Initial answer', sessionId: 'codex-sess-77' });
  assert.equal(await runAgent(config, 'dev', 'Inspect the repo', { launch: firstLaunch, store, stdout: sink(), stderr: sink() }), 0);
  const [firstRun] = store.listRuns({ kind: 'agent', limit: 1 });
  assert.equal(firstRun.status, 'ok');
  assert.equal(firstRun.tool, 'codex');
  assert.equal(firstRun.session_id, 'codex-sess-77');

  // 2. Call `say` on that finished run and capture the detached command it spawns.
  const spawned = [];
  const spawn = (_cmd, args) => { spawned.push(args); return { pid: 8080, unref() {} }; };
  const reply = await executeOperation('say', { run_id: firstRun.id, message: 'Now fix the bug' }, {
    config, store, spawn, env: {}, nowIso: '2026-12-13T10:05:00.000Z',
  });
  assert.equal(reply.continued, true);
  assert.equal(reply.resumed_session, true);
  assert.equal(reply.session_id, 'codex-sess-77');
  assert.ok(reply.continued_run_id);

  // 3. Execute the exact detached `agent` args against a fake runner and verify it resumes the same session.
  const agentIdx = spawned[0].indexOf('agent');
  const cliArgs = ['--config', ws.configPath, ...spawned[0].slice(agentIdx)];
  const secondLaunch = fakeLaunch({ answer: 'Bug fixed!', sessionId: 'codex-sess-77' });
  const exitCode = await main(cliArgs, { env: {}, store, launch: secondLaunch, stdout: sink(), stderr: sink() });
  assert.equal(exitCode, 0);
  assert.equal(secondLaunch.calls.length, 1);
  assert.equal(secondLaunch.calls[0].candidate.tool, 'codex');
  assert.equal(secondLaunch.calls[0].opts.session.resume, true);
  assert.equal(secondLaunch.calls[0].opts.session.id, 'codex-sess-77');
  assert.equal(secondLaunch.calls[0].prompt, 'Now fix the bug');
  const continuedRun = store.getRun(reply.continued_run_id);
  assert.equal(continuedRun.status, 'ok');
  assert.equal(continuedRun.session_id, 'codex-sess-77');

  // 4. When the runner does not support resume, `say` starts a new run with a transcript summary.
  const spawnedFallback = [];
  const nonResumeReply = await executeOperation('say', { run_id: firstRun.id, message: 'Retry without resume' }, {
    config,
    store,
    spawn: (_cmd, args) => { spawnedFallback.push(args); return { pid: 8081, unref() {} }; },
    getRunner: () => ({ CAPABILITIES: { resume: false, steer: false } }),
    env: {},
    nowIso: '2026-12-13T10:06:00.000Z',
  });
  assert.equal(nonResumeReply.continued, true);
  assert.equal(nonResumeReply.resumed_session, false);
  assert.ok(!spawnedFallback[0].includes('--resume-session'));
  const promptArg = spawnedFallback[0][spawnedFallback[0].indexOf('agent') + 2];
  assert.match(promptArg, /Continuation of run #/);
  assert.match(promptArg, /Initial answer/);
  assert.match(promptArg, /Retry without resume/);
  store.close();
});

// ---- 4. `run_stop` signals the process group and refuses finished runs ------------------

test('run_stop sends SIGINT then SIGTERM after grace period to the process group and refuses finished runs', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  const runDir1 = path.join(config.logsDir, 'agents', 'dev', 'stop-1');
  fs.mkdirSync(runDir1, { recursive: true });
  fs.writeFileSync(path.join(runDir1, 'agent.log'), 'working...\n');
  const run1 = store.startRun({ kind: 'agent', name: 'dev', pid: 43210, logDir: runDir1 });

  // Stubborn on SIGINT, exits on SIGTERM -> gets SIGINT then SIGTERM, verified stopped.
  let alive1 = true;
  const signals1 = [];
  const stop1 = await executeOperation('run_stop', { id: run1 }, {
    config,
    store,
    nowIso: '2026-12-13T11:00:00.000Z',
    kill: (pid, sig) => { signals1.push([pid, sig]); if (sig === 'SIGTERM') alive1 = false; },
    isAlive: () => alive1,
    stopGraceMs: 100,
    sleep: async () => {},
  });
  assert.deepEqual(signals1, [[-43210, 'SIGINT'], [-43210, 'SIGTERM']]);
  assert.deepEqual(stop1.signals, ['SIGINT', 'SIGTERM']);
  assert.equal(stop1.stopped, true);
  assert.equal(stop1.status, 'error');
  assert.equal(stop1.summary, 'stopped by user');
  const after1 = store.getRun(run1);
  assert.equal(after1.status, 'error');
  assert.equal(after1.summary, 'stopped by user');
  assert.match(fs.readFileSync(path.join(runDir1, 'agent.log'), 'utf8'), /Stopped by user \(SIGINT -> SIGTERM\)/);

  // Refuses finished runs (409 via registry / HTTP).
  await assert.rejects(
    executeOperation('run_stop', { id: run1 }, { config, store, nowIso: '2026-12-13T11:01:00.000Z' }),
    (err) => err.status === 409 && /not running/.test(err.message),
  );

  // Cooperative process: exits on SIGINT -> never receives SIGTERM.
  let alive = true;
  const signals2 = [];
  const run2 = store.startRun({ kind: 'agent', name: 'dev', pid: 43211 });
  const { token } = seedOwner(store);
  const auth = { Authorization: `Bearer ${token}` };
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
    kill: (pid, sig) => { signals2.push([pid, sig]); if (sig === 'SIGINT') alive = false; },
    isAlive: () => alive,
    stopGraceMs: 100,
    sleep: async () => {},
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const httpStop = await srv.server.dispatch('POST', `/api/runs/${run2}/stop`, {
    headers: { 'Content-Type': 'application/json', ...auth },
    body: '{}',
  });
  assert.equal(httpStop.status, 200);
  assert.deepEqual(signals2, [[-43211, 'SIGINT']]);
  assert.deepEqual(httpStop.json.signals, ['SIGINT']);

  const httpSecond = await srv.server.dispatch('POST', `/api/runs/${run2}/stop`, {
    headers: { 'Content-Type': 'application/json', ...auth },
    body: '{}',
  });
  assert.equal(httpSecond.status, 409);
});

// ---- 5. `run_steer` on a supporting runner versus a non-supporting one ------------------

test('run_steer stops current turn, logs steer note, resumes same session on same run id, and rejects non-supporting runners', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  const runDir = path.join(config.logsDir, 'agents', 'dev', 'steer-1');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'agent.log'), 'first turn output\n');
  const runId = store.startRun({ kind: 'agent', name: 'dev', pid: 55100, logDir: runDir, sessionId: 'sess-steer-1' });
  store.setRunExecution(runId, { tool: 'claude', model: 'sonnet' });

  // Supporting runner: stops old turn, keeps run id, writes steer note, spawns resume continuation.
  const signals = [];
  const spawned = [];
  const steered = await executeOperation('run_steer', { id: runId, message: 'Switch to plan B' }, {
    config,
    store,
    env: {},
    nowIso: '2026-12-13T12:00:00.000Z',
    kill: (pid, sig) => signals.push([pid, sig]),
    isAlive: () => false,
    stopGraceMs: 50,
    sleep: async () => {},
    spawn: (_cmd, args) => { spawned.push(args); return { pid: 55200, unref() {} }; },
  });

  assert.equal(steered.id, runId);
  assert.equal(steered.status, 'running');
  assert.equal(steered.session_id, 'sess-steer-1');
  assert.equal(steered.pid, 55200);
  assert.equal(steered.steered, true);
  assert.deepEqual(signals, [[-55100, 'SIGINT']]);
  assert.ok(spawned[0].includes('--steer'));
  assert.ok(spawned[0].includes('--run-id') && spawned[0].includes(String(runId)));
  assert.ok(spawned[0].includes('--resume-session') && spawned[0].includes('sess-steer-1'));
  assert.match(fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8'), /--- Steer \(.*\): Switch to plan B ---/);

  // Run the spawned steered continuation and confirm it finishes the SAME run ID and keeps agent.log.
  const agentIdx = spawned[0].indexOf('agent');
  const steerLaunch = fakeLaunch({ answer: 'Plan B done', sessionId: 'sess-steer-1' });
  const code = await main(['--config', ws.configPath, ...spawned[0].slice(agentIdx)], {
    env: {}, store, launch: steerLaunch, stdout: sink(), stderr: sink(),
  });
  assert.equal(code, 0);
  assert.equal(steerLaunch.calls[0].opts.session.resume, true);
  assert.equal(steerLaunch.calls[0].opts.session.id, 'sess-steer-1');
  assert.equal(store.getRun(runId).status, 'ok');
  assert.equal(store.listRuns({ kind: 'agent' }).length, 1);

  // Non-supporting runner: rejected with a clear error.
  const run2 = store.startRun({ kind: 'agent', name: 'dev', pid: 55300, sessionId: 'no-resume' });
  store.setRunExecution(run2, { tool: 'agy', model: 'pro' });
  await assert.rejects(
    executeOperation('run_steer', { id: run2, message: 'Try steer' }, {
      config,
      store,
      env: {},
      nowIso: '2026-12-13T12:05:00.000Z',
      getRunner: () => ({ CAPABILITIES: { resume: false, steer: false } }),
    }),
    (err) => err.status === 501 && /does not support steer/.test(err.message),
  );
  store.close();
});

// ---- 6. `run_log` with `since` (byte offset) -------------------------------------------

test('run_log with since returns incremental byte-offset slices over registry and HTTP', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const { token } = seedOwner(store);
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const runDir = path.join(config.logsDir, 'agents', 'dev', 'tail-1');
  fs.mkdirSync(runDir, { recursive: true });
  const logFile = path.join(runDir, 'agent.log');
  fs.writeFileSync(logFile, 'line 1\nline 2\n', 'utf8');
  const runId = store.startRun({ kind: 'agent', name: 'dev', logDir: runDir });

  const initial = await srv.server.dispatch('GET', `/api/runs/${runId}/log`, auth);
  assert.equal(initial.status, 200);
  assert.equal(initial.json.log, 'line 1\nline 2\n');
  assert.equal(initial.json.log_offset, 0);
  assert.equal(initial.json.next_offset, 14);
  assert.equal(initial.json.log_size, 14);

  // Append more bytes and read only from `since=14`.
  fs.appendFileSync(logFile, 'line 3\nline 4\n', 'utf8');
  const delta = await srv.server.dispatch('GET', `/api/runs/${runId}/log?since=14`, auth);
  assert.equal(delta.status, 200);
  assert.equal(delta.json.log, 'line 3\nline 4\n');
  assert.equal(delta.json.log_offset, 14);
  assert.equal(delta.json.next_offset, 28);
  assert.equal(delta.json.log_truncated, false);

  // Bounded chunk with `since` + `tail_bytes`.
  const capped = await srv.server.dispatch('GET', `/api/runs/${runId}/log?since=14&tail_bytes=7`, auth);
  assert.equal(capped.status, 200);
  assert.equal(capped.json.log, 'line 3\n');
  assert.equal(capped.json.next_offset, 21);
  assert.equal(capped.json.log_truncated, true);

  // Offset at or past EOF returns empty string cleanly.
  const eof = await srv.server.dispatch('GET', `/api/runs/${runId}/log?since=9999`, auth);
  assert.equal(eof.status, 200);
  assert.equal(eof.json.log, '');
  assert.equal(eof.json.next_offset, 28);
});

// ---- 7. `run_output` SSE stream event is throttled to at most once per second per run ---

test('run_output SSE stream event emits new log size and is throttled to at most once per second per run', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const { token } = seedOwner(store);

  let nowMs = Date.parse('2026-12-13T13:00:00.000Z');
  const timers = {
    intervals: [],
    setInterval(fn, ms) { const entry = { fn, ms }; this.intervals.push(entry); return { entry, unref() {} }; },
    clearInterval() {},
    firePoll() { for (const entry of this.intervals) if (entry.ms === STREAM_POLL_INTERVAL_MS) entry.fn(); },
  };
  const srv = await startServer(config, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    clock: () => nowMs,
    schedulerOptions: { pass: async () => 0, timers },
    channelOptions: { timers },
    serviceOptions: { timers },
    streamOptions: { timers, clock: () => nowMs, outputThrottleMs: STREAM_OUTPUT_THROTTLE_MS },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  const runDir = path.join(config.logsDir, 'agents', 'dev', 'stream-out');
  fs.mkdirSync(runDir, { recursive: true });
  const logFile = path.join(runDir, 'agent.log');
  fs.writeFileSync(logFile, '', 'utf8');
  const runId = store.startRun({ kind: 'agent', name: 'dev', logDir: runDir });

  const sse = await srv.server.openStream('GET', '/api/stream', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(sse.status, 200);

  // First growth at t = 0 -> emits run_output.
  fs.appendFileSync(logFile, 'chunk-1\n', 'utf8');
  timers.firePoll();
  let outputs = parseSseFrames(sse.text()).filter((f) => f.event === 'run_output');
  assert.equal(outputs.length, 1);
  assert.deepEqual(outputs[0].data, { run_id: runId, size: 8 });

  // Rapid growths at t + 200ms and t + 600ms -> throttled (no new event).
  nowMs += 200;
  fs.appendFileSync(logFile, 'chunk-2\n', 'utf8');
  timers.firePoll();
  nowMs += 400;
  fs.appendFileSync(logFile, 'chunk-3\n', 'utf8');
  timers.firePoll();
  outputs = parseSseFrames(sse.text()).filter((f) => f.event === 'run_output');
  assert.equal(outputs.length, 1);

  // After >= 1000ms since last emit -> emits latest size (24 bytes).
  nowMs += 400; // total +1000ms
  timers.firePoll();
  outputs = parseSseFrames(sse.text()).filter((f) => f.event === 'run_output');
  assert.equal(outputs.length, 2);
  assert.deepEqual(outputs[1].data, { run_id: runId, size: 24 });

  // No growth -> no duplicate emit even after another second.
  nowMs += 2000;
  timers.firePoll();
  outputs = parseSseFrames(sse.text()).filter((f) => f.event === 'run_output');
  assert.equal(outputs.length, 2);

  sse.close();
  assert.equal(getRunner('claude').CAPABILITIES.resume, true);
  assert.equal(typeof startEventStream, 'function');
});

// ---- 8. Unit tests of stopProcessGroup signal sequence & runner_pgid targeting ----------

test('stopProcessGroup unit tests cover SIGINT-only, SIGINT->SIGTERM, SIGINT->SIGTERM->SIGKILL, ESRCH, and still-terminating', async () => {
  // 1. Group already gone (ESRCH on first signal)
  const esrchKill = () => { const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err; };
  assert.deepEqual(await stopProcessGroup(9001, { kill: esrchKill, isAlive: () => false, sleep: async () => {} }), {
    signals: [], stopped: true, existed: false,
  });

  // 2. Exits immediately on SIGINT
  let alive = true;
  const sent1 = [];
  const res1 = await stopProcessGroup(9002, {
    kill: (pid, sig) => { sent1.push([pid, sig]); if (sig === 'SIGINT') alive = false; },
    isAlive: () => alive,
    graceMs: 100,
    sleep: async () => {},
  });
  assert.deepEqual(sent1, [[-9002, 'SIGINT']]);
  assert.deepEqual(res1, { signals: ['SIGINT'], stopped: true, existed: true });

  // 3. Ignores SIGINT, exits on SIGTERM after grace period
  alive = true;
  const sent2 = [];
  let waited2 = 0;
  const res2 = await stopProcessGroup(9003, {
    kill: (pid, sig) => { sent2.push([pid, sig]); if (sig === 'SIGTERM') alive = false; },
    isAlive: () => alive,
    graceMs: 120,
    killGraceMs: 150,
    pollMs: 40,
    sleep: async (ms) => { waited2 += ms; },
  });
  assert.deepEqual(sent2, [[-9003, 'SIGINT'], [-9003, 'SIGTERM']]);
  assert.equal(waited2, 120);
  assert.deepEqual(res2, { signals: ['SIGINT', 'SIGTERM'], stopped: true, existed: true });

  // 4. Ignores SIGINT and SIGTERM, dies on SIGKILL after second grace
  alive = true;
  const sent3 = [];
  let waited3 = 0;
  const res3 = await stopProcessGroup(9004, {
    kill: (pid, sig) => { sent3.push([pid, sig]); if (sig === 'SIGKILL') alive = false; },
    isAlive: () => alive,
    graceMs: 100,
    killGraceMs: 150,
    pollMs: 50,
    sleep: async (ms) => { waited3 += ms; },
  });
  assert.deepEqual(sent3, [[-9004, 'SIGINT'], [-9004, 'SIGTERM'], [-9004, 'SIGKILL']]);
  assert.equal(waited3, 250);
  assert.deepEqual(res3, { signals: ['SIGINT', 'SIGTERM', 'SIGKILL'], stopped: true, existed: true });

  // 5. Never dies even after SIGKILL -> stopped: false
  const sent4 = [];
  const res4 = await stopProcessGroup(9005, {
    kill: (pid, sig) => { sent4.push([pid, sig]); },
    isAlive: () => true,
    graceMs: 50,
    killGraceMs: 50,
    verifyMs: 50,
    pollMs: 25,
    sleep: async () => {},
  });
  assert.deepEqual(sent4, [[-9005, 'SIGINT'], [-9005, 'SIGTERM'], [-9005, 'SIGKILL']]);
  assert.deepEqual(res4, { signals: ['SIGINT', 'SIGTERM', 'SIGKILL'], stopped: false, existed: true });
});

test('run_stop and run_steer target runner_pgid group and direct parent pid, and report still_terminating when unkillable', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // 1. Run with runner_pgid: signals -runner_pgid (SIGINT -> SIGTERM -> SIGKILL) and +parentPid, NEVER -parentPid.
  const run1 = store.startRun({ kind: 'agent', name: 'dev', pid: 60100 });
  store.setRunPgid(run1, 60200);
  const aliveSet = new Set([60100, 60200]);
  const calls1 = [];
  const stop1 = await executeOperation('run_stop', { id: run1 }, {
    config,
    store,
    nowIso: '2026-12-13T14:00:00.000Z',
    kill: (pid, sig) => {
      calls1.push([pid, sig]);
      if (pid === -60200 && sig === 'SIGKILL') aliveSet.delete(60200);
      if (pid === 60100 && sig === 'SIGTERM') aliveSet.delete(60100);
    },
    isAlive: (id) => aliveSet.has(id),
    stopGraceMs: 50,
    sleep: async () => {},
  });
  assert.deepEqual(calls1, [[-60200, 'SIGINT'], [-60200, 'SIGTERM'], [-60200, 'SIGKILL'], [60100, 'SIGTERM']]);
  assert.equal(stop1.stopped, true);
  assert.equal(stop1.runner_pgid, 60200);
  assert.deepEqual(stop1.signals, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.equal(store.getRun(run1).status, 'error');
  assert.equal(store.getRun(run1).summary, 'stopped by user');

  // 2. Unkillable group: run_stop reports still_terminating, keeps run status running, and CLI exits 1.
  const run2 = store.startRun({ kind: 'agent', name: 'dev', pid: 60110 });
  store.setRunPgid(run2, 60210);
  const cliOut = sink();
  const cliCode = await main(['--config', ws.configPath, 'run', 'stop', String(run2)], {
    env: {},
    store,
    stdout: cliOut,
    stderr: sink(),
    kill: () => {},
    isAlive: () => true,
    stopGraceMs: 40,
    sleep: async () => {},
  });
  assert.equal(cliCode, 1);
  assert.match(cliOut.text(), /is still terminating/);
  assert.equal(store.getRun(run2).status, 'running');
  assert.equal(store.getRun(run2).summary, 'stopped by user');

  // 3. run_steer targets runner_pgid group instead of parent pid group.
  const run3 = store.startRun({ kind: 'agent', name: 'dev', pid: 60300, sessionId: 'sess-pgid-steer' });
  store.setRunExecution(run3, { tool: 'claude', model: 'sonnet', runnerPgid: 60400 });
  const steerAlive = new Set([60300, 60400]);
  const steerCalls = [];
  const steered = await executeOperation('run_steer', { id: run3, message: 'Change direction' }, {
    config,
    store,
    env: {},
    nowIso: '2026-12-13T14:05:00.000Z',
    kill: (pid, sig) => {
      steerCalls.push([pid, sig]);
      if (pid === -60400 && sig === 'SIGINT') {
        steerAlive.delete(60400);
        steerAlive.delete(60300);
      }
    },
    isAlive: (id) => steerAlive.has(id),
    stopGraceMs: 50,
    sleep: async () => {},
    spawn: () => ({ pid: 60500, unref() {} }),
  });
  assert.deepEqual(steerCalls, [[-60400, 'SIGINT']]);
  assert.equal(steered.pid, 60500);
  assert.equal(steered.steered, true);
  store.close();
});

// ---- 9. Real integration tests with a sleeping fake runner CLI --------------------------

function writeFakeRunnerScript(binDir, toolName, { ignoreSignals = [] } = {}) {
  const scriptPath = path.join(binDir, `${toolName}-impl.mjs`);
  const ignoreCode = ignoreSignals.map((sig) => `process.on('${sig}', () => {});`).join('\n');
  fs.writeFileSync(scriptPath, [
    ignoreCode,
    `process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-live-sess' }) + '\\n');`,
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'), 'utf8');
  const wrapperPath = path.join(binDir, toolName);
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return wrapperPath;
}

function readLinuxPgid(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    // Fields after ')': state(0), ppid(1), pgrp(2), ...
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

async function waitForCondition(fn, timeoutMs = 8000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return fn();
}

function waitForChildExit(child, timeoutMs = 8000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child ${child.pid} did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test('real integration: run_stop kills a fake runner child started from a non-leader shell group and finishes run cleanly', async (t) => {
  if (!SUBPROCESS_AVAILABLE) return t.skip('this environment forbids test subprocesses');
  const ws = makeWorkspace();
  const binDir = tmpDir();
  writeFakeRunnerScript(binDir, 'claude');

  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // Launch crewboss agent from /bin/sh in a detached shell group so crewboss agent is NOT its own group leader
  // (reproducing the exact live bug where agent PID != PGID === shell PID).
  const env = { ...cleanTestEnv(), PATH: `${binDir}:${process.env.PATH ?? ''}` };
  const shell = realSpawn('/bin/sh', [
    '-c',
    '"$0" "$1" --config "$2" agent dev "sleep task"; rc=$?; exit $rc',
    process.execPath,
    CREWBOSS_BIN,
    ws.configPath,
  ], { cwd: ws.root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });

  t.after(() => {
    try { process.kill(-shell.pid, 'SIGKILL'); } catch { /* already gone */ }
    const latest = store.listRuns({ kind: 'agent', limit: 1 })[0];
    if (latest?.runner_pgid) {
      try { process.kill(-latest.runner_pgid, 'SIGKILL'); } catch { /* already gone */ }
    }
    store.close();
  });

  const running = await waitForCondition(() => {
    const [r] = store.listRuns({ kind: 'agent', limit: 1 });
    return r && r.status === 'running' && r.pid > 0 && r.runner_pgid > 0 && r.session_id === 'fake-live-sess' ? r : null;
  });
  assert.ok(running, 'expected running agent with recorded pid and runner_pgid');
  const agentPid = running.pid;
  const runnerPgid = running.runner_pgid;
  assert.notEqual(agentPid, shell.pid, 'crewboss agent must be a child of /bin/sh, not the shell leader');
  assert.notEqual(runnerPgid, agentPid, 'runner child must have its own PID/PGID');

  if (process.platform === 'linux') {
    assert.equal(readLinuxPgid(agentPid), shell.pid, 'crewboss agent must share the launching shell PGID');
    assert.equal(readLinuxPgid(runnerPgid), runnerPgid, 'runner child must be its own process group leader');
  }

  // Stop the run through the real run_stop operation (real process.kill, real groupAlive/pidAlive).
  const stopRes = await executeOperation('run_stop', { id: running.id }, {
    config,
    store,
    nowIso: new Date().toISOString(),
    stopGraceMs: 1500,
  });
  assert.equal(stopRes.stopped, true);
  assert.equal(stopRes.status, 'error');
  assert.equal(stopRes.summary, 'stopped by user');
  assert.deepEqual(stopRes.signals, ['SIGINT']);
  assert.equal(stopRes.runner_pgid, runnerPgid);

  // Runner child PID must be gone immediately after run_stop returns.
  assert.throws(() => process.kill(runnerPgid, 0), { code: 'ESRCH' });

  // Shell exited cleanly (was never killed by a signal) and crewboss agent is gone.
  const shellExit = await waitForChildExit(shell);
  assert.equal(shellExit.signal, null);
  assert.throws(() => process.kill(agentPid, 0), { code: 'ESRCH' });

  // Run record was cleanly finished with "stopped by user".
  const finished = store.getRun(running.id);
  assert.equal(finished.status, 'error');
  assert.equal(finished.summary, 'stopped by user');
  assert.ok(finished.ended_at);
  assert.equal(finished.runner_pgid, null);
});

test('real integration: run_stop escalates SIGINT -> SIGTERM -> SIGKILL when fake runner ignores SIGINT and SIGTERM', async (t) => {
  if (!SUBPROCESS_AVAILABLE) return t.skip('this environment forbids test subprocesses');
  const ws = makeWorkspace();
  const binDir = tmpDir();
  writeFakeRunnerScript(binDir, 'claude', { ignoreSignals: ['SIGINT', 'SIGTERM'] });

  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  const env = { ...cleanTestEnv(), PATH: `${binDir}:${process.env.PATH ?? ''}` };

  const agentProc = realSpawn(process.execPath, [CREWBOSS_BIN, '--config', ws.configPath, 'agent', 'dev', 'stubborn task'], {
    cwd: ws.root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let runnerPgid = null;
  t.after(() => {
    try { process.kill(agentProc.pid, 'SIGKILL'); } catch { /* gone */ }
    if (runnerPgid) { try { process.kill(-runnerPgid, 'SIGKILL'); } catch { /* gone */ } }
    store.close();
  });

  const running = await waitForCondition(() => {
    const [r] = store.listRuns({ kind: 'agent', limit: 1 });
    return r && r.status === 'running' && r.runner_pgid > 0 && r.session_id === 'fake-live-sess' ? r : null;
  });
  assert.ok(running, 'expected running agent with runner_pgid');
  runnerPgid = running.runner_pgid;

  const stopRes = await executeOperation('run_stop', { id: running.id }, {
    config,
    store,
    nowIso: new Date().toISOString(),
    stopGraceMs: 150,
  });
  assert.equal(stopRes.stopped, true);
  assert.deepEqual(stopRes.signals, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  assert.throws(() => process.kill(runnerPgid, 0), { code: 'ESRCH' });

  await waitForChildExit(agentProc);
  const finished = store.getRun(running.id);
  assert.equal(finished.status, 'error');
  assert.equal(finished.summary, 'stopped by user');
});

test('real integration: killing parent crewboss process kills its detached runner child group', async (t) => {
  if (!SUBPROCESS_AVAILABLE) return t.skip('this environment forbids test subprocesses');
  const ws = makeWorkspace();
  const binDir = tmpDir();
  writeFakeRunnerScript(binDir, 'claude');

  const store = openStore(ws.root);
  const env = { ...cleanTestEnv(), PATH: `${binDir}:${process.env.PATH ?? ''}` };

  const agentProc = realSpawn(process.execPath, [CREWBOSS_BIN, '--config', ws.configPath, 'agent', 'dev', 'orphan check'], {
    cwd: ws.root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let runnerPgid = null;
  t.after(() => {
    try { process.kill(agentProc.pid, 'SIGKILL'); } catch { /* gone */ }
    if (runnerPgid) { try { process.kill(-runnerPgid, 'SIGKILL'); } catch { /* gone */ } }
    store.close();
  });

  const running = await waitForCondition(() => {
    const [r] = store.listRuns({ kind: 'agent', limit: 1 });
    return r && r.status === 'running' && r.runner_pgid > 0 && r.session_id === 'fake-live-sess' ? r : null;
  });
  assert.ok(running, 'expected running agent with runner_pgid');
  runnerPgid = running.runner_pgid;

  // Kill the parent crewboss agent process directly; it must forward termination to the detached runner group.
  process.kill(agentProc.pid, 'SIGTERM');
  await waitForChildExit(agentProc);

  const gone = await waitForCondition(() => {
    try {
      process.kill(runnerPgid, 0);
      return false;
    } catch (err) {
      return err.code === 'ESRCH';
    }
  }, 3000);
  assert.equal(gone, true, 'detached runner child must not be orphaned when parent dies');
});
