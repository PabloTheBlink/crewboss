import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { beginRound, finishRound, launchRound, selectRoundCandidates, writeRoundPrompt } from '../src/round.js';
import { openStore } from '../src/store.js';
import { fakeLaunch, sink, tmpDir } from './helpers.js';

test('shared round pipeline records agent routine and duty launches', async () => {
  const root = tmpDir();
  const store = openStore(root);
  const duty = store.createDuty({ title: 'Queue', goal: 'Review queue' });
  const candidate = { tool: 'codex', model: 'gpt-test', paid: false };
  const selected = await selectRoundCandidates({}, { fixed: candidate, which: () => '/bin/codex' });
  assert.deepEqual(selected.usable, [candidate]);
  for (const [kind, name, dutyId] of [['agent', 'dev', null], ['routine', 'audit', null], ['duty', duty.title, duty.id]]) {
    const { id, runDir } = beginRound(store, { kind, name, dutyId, base: path.join(root, 'logs', kind) });
    writeRoundPrompt(runDir, `${kind} prompt`, { candidates: selected.usable });
    const launch = fakeLaunch({ answer: `${kind} answer` });
    const result = await launchRound({ candidates: selected.usable, prompt: `${kind} prompt`, runDir, workDir: root,
      options: { launcher: launch, stdout: sink(), stderr: sink() } });
    assert.equal(result.answer, `${kind} answer`);
    assert.equal(launch.calls.length, 1);
    assert.equal(fs.readFileSync(path.join(runDir, 'prompt.txt'), 'utf8'), `${kind} prompt`);
    finishRound(store, id, { status: 'ok', tool: result.chosen.tool, model: result.chosen.model, exitCode: 0,
      ...(dutyId ? { actions: ['Reviewed'], nextCheckAt: new Date().toISOString() } : {}) });
    const recorded = store.getRun(id);
    assert.equal(recorded.kind, kind);
    assert.equal(recorded.tool, 'codex');
    assert.equal(recorded.model, 'gpt-test');
    assert.equal(recorded.exit_code, 0);
    assert.equal(recorded.log_dir, runDir);
    if (dutyId) assert.deepEqual(recorded.actions, ['Reviewed']);
  }
  store.close();
});
