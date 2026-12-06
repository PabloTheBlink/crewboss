import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { isValidScope, memorySection } from '../src/memory.js';
import { syncConfigTasks } from '../src/recurring.js';
import { parseReport } from '../src/report-parser.js';
import { runRecurringTask } from '../src/round.js';
import { openStore } from '../src/store.js';
import {
  answerWith, fakeLaunch, fakeTracker, makeTaskWorkspace, makeWorkspace, sink, tmpDir,
} from './helpers.js';

const objects = (db, type) => db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type).map((r) => r.name);
const memoryTriggers = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'memory'").all().map((r) => r.name);

function withStore(root, options, fn) {
  const store = openStore(root, options);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

test('migration 3 adds the memory table and an FTS5 index when SQLite has FTS5', () => {
  withStore(tmpDir(), {}, (s) => {
    assert.ok(s.version >= 3);
    assert.equal(s.fts, true);
    assert.ok(objects(s.db, 'table').includes('memory'));
    assert.ok(objects(s.db, 'table').includes('memory_fts'));
    assert.deepEqual(memoryTriggers(s.db).sort(), ['memory_ad', 'memory_ai', 'memory_au']);
  });
});

test('memory notes can be added, listed by scope, searched and removed', () => {
  withStore(tmpDir(), {}, (s) => {
    const a = s.addMemory({ scope: 'global', text: 'Deploys happen on Tuesdays', author: 'ana' });
    const b = s.addMemory({ scope: 'task:rt-a1b2c3d4', text: 'The staging server is slow on Mondays' });
    s.addMemory({ scope: 'task:rt-a1b2c3d4', text: 'Ignore the legacy folder' });
    assert.equal(a.author, 'ana');
    assert.match(a.created_at, /T/);
    assert.deepEqual(s.listMemory().map((n) => n.id), [3, 2, 1]);
    assert.deepEqual(s.listMemory({ scopes: ['global'] }).map((n) => n.id), [a.id]);
    assert.deepEqual(s.listMemory({ scopes: [] }), []);
    assert.deepEqual(s.searchMemory('server slow').map((n) => n.id), [b.id]);
    assert.deepEqual(s.searchMemory('mondays', { scopes: ['global'] }), []);
    assert.deepEqual(s.searchMemory('  '), []);
    assert.deepEqual(s.searchMemory('"quoted" OR tricky*'), []);
    assert.equal(s.removeMemory(b.id), true);
    assert.equal(s.removeMemory(b.id), false);
    assert.deepEqual(s.searchMemory('staging'), []);
  });
});

test('the full-text index follows updates and deletes through its triggers', () => {
  withStore(tmpDir(), {}, (s) => {
    const note = s.addMemory({ scope: 'global', text: 'alpha' });
    s.db.prepare('UPDATE memory SET text = ? WHERE id = ?').run('beta', note.id);
    assert.deepEqual(s.searchMemory('alpha'), []);
    assert.deepEqual(s.searchMemory('beta').map((n) => n.id), [note.id]);
    s.db.prepare('DELETE FROM memory').run();
    assert.deepEqual(s.searchMemory('beta'), []);
  });
});

test('without FTS5 the store still works and search falls back to LIKE', () => {
  withStore(tmpDir(), { fts5: false }, (s) => {
    assert.equal(s.fts, false);
    assert.ok(!objects(s.db, 'table').includes('memory_fts'));
    s.addMemory({ scope: 'global', text: 'Use 100% of the budget_2026 sheet' });
    s.addMemory({ scope: 'global', text: 'Use 100 of them' });
    assert.equal(s.searchMemory('100% budget_2026').length, 1);
    assert.equal(s.searchMemory('USE').length, 2);
    assert.deepEqual(s.searchMemory('100%x'), []);
  });
});

test('reopening with FTS5 after a session without it rebuilds the index', () => {
  const root = tmpDir();
  withStore(root, {}, (s) => s.addMemory({ scope: 'global', text: 'written with fts' }));
  withStore(root, { fts5: false }, (s) => {
    assert.deepEqual(memoryTriggers(s.db), [], 'triggers are dropped so writes keep working');
    s.addMemory({ scope: 'global', text: 'written without fts' });
  });
  withStore(root, {}, (s) => {
    assert.equal(s.fts, true);
    assert.equal(s.searchMemory('without').length, 1);
    assert.equal(s.searchMemory('written').length, 2);
  });
});

test('scopes are global, persona:<name>, project:<id>, task:<id>, team:<id> or member:<id>', () => {
  for (const scope of ['global', 'persona:dev', 'task:rt-a1b2c3d4', 'project:PROJ-1', 'project:Sales Web', 'team:a1b2c3d4', 'member:a1b2c3d4']) {
    assert.equal(isValidScope(scope), true, scope);
  }
  for (const scope of ['', 'Global', 'persona:', 'persona:Bad Name', 'routine:audit', 'duty:a1b2c3d4', 'task:../x', 'task:nope', 'project:', 'project:a\nb', 'team:x', 'member:x', 7]) {
    assert.equal(isValidScope(scope), false, String(scope));
  }
});

test('the memory section lists the newest notes of its scopes within the byte cap', () => {
  withStore(tmpDir(), {}, (s) => {
    assert.equal(memorySection(s, ['global']), '');
    s.addMemory({ scope: 'global', text: 'old note' });
    s.addMemory({ scope: 'persona:other', text: 'not mine' });
    s.addMemory({ scope: 'persona:dev', text: 'multi\nline note' });
    assert.equal(memorySection(s, ['global', 'persona:dev']), '# Memory\n\n- [persona:dev] multi line note\n- [global] old note\n');
    const firstLine = Buffer.byteLength('- [persona:dev] multi line note\n');
    assert.match(memorySection(s, ['global', 'persona:dev'], firstLine), /^# Memory\n\n- \[persona:dev\] multi line note\nMemory is over its limit:/);
    assert.match(memorySection(s, ['global', 'persona:dev'], firstLine - 1), /^# Memory\n\nMemory is over its limit:/);
    assert.equal(memorySection(s, ['global', 'persona:dev'], 0), '');
  });
});

test('memory over-limit hint appears only when notes were dropped', () => {
  withStore(tmpDir(), {}, (s) => {
    s.addMemory({ scope: 'global', text: 'APPROVED: keep the current plan' });
    const full = memorySection(s, ['global'], 1000);
    assert.doesNotMatch(full, /Memory is over its limit/);
    s.addMemory({ scope: 'global', text: 'PREFERENCE: send brief updates' });
    const capped = memorySection(s, ['global'], Buffer.byteLength('- [global] PREFERENCE: send brief updates\n'));
    assert.match(capped, /Memory is over its limit: merge duplicate or outdated notes/);
    assert.match(capped, /keep APPROVED\/DENIED\/PREFERENCE notes/);
    assert.doesNotMatch(capped, /APPROVED: keep the current plan/);
  });
});

test('memory_max_bytes defaults to 8 KB and is validated', () => {
  const { configPath } = makeWorkspace();
  assert.equal(loadConfig(configPath).memoryMaxBytes, 8192);
  for (const value of [-1, 1.5, '8k', 2_000_000]) {
    const ws = makeWorkspace({ memory_max_bytes: value });
    assert.throws(() => loadConfig(ws.configPath), /memory_max_bytes/, String(value));
  }
  assert.equal(loadConfig(makeWorkspace({ memory_max_bytes: 0 }).configPath).memoryMaxBytes, 0);
});

test('memory.remember_answers defaults to true and requires a boolean', () => {
  assert.equal(loadConfig(makeWorkspace().configPath).rememberAnswers, true);
  assert.equal(loadConfig(makeWorkspace({ memory: { remember_answers: false } }).configPath).rememberAnswers, false);
  for (const value of [null, 'false', 0]) {
    assert.throws(() => loadConfig(makeWorkspace({ memory: { remember_answers: value } }).configPath), /remember_answers/);
  }
  assert.throws(() => loadConfig(makeWorkspace({ memory: { unknown: true } }).configPath), /remember_answers/);
});

test('an agent prompt gets global and persona notes before the task, and nothing else', async () => {
  const { root, configPath } = makeWorkspace();
  const config = loadConfig(configPath);
  withStore(root, {}, (s) => {
    s.addMemory({ scope: 'global', text: 'Global rule' });
    s.addMemory({ scope: 'persona:dev', text: 'Dev habit' });
    s.addMemory({ scope: 'persona:other', text: 'Other habit' });
    s.addMemory({ scope: 'task:rt-a1b2c3d4', text: 'Task fact' });
  });
  const launch = fakeLaunch();
  await runAgent(config, 'dev', 'Do it', { launch, stdout: sink(), stderr: sink() });
  const { prompt } = launch.calls[0];
  assert.match(prompt, /# Memory\n\n- \[persona:dev\] Dev habit\n- \[global\] Global rule\n\n# Communication\n[\s\S]*\n# Task\n\nDo it/);
  assert.ok(!prompt.includes('Other habit'));
  assert.ok(!prompt.includes('Task fact'));
});

test('without notes, or with memory_max_bytes 0, there is no memory section', async () => {
  const empty = makeWorkspace();
  const launch = fakeLaunch();
  await runAgent(loadConfig(empty.configPath), 'dev', 'Do it', { launch, stdout: sink(), stderr: sink() });
  assert.ok(!launch.calls[0].prompt.includes('# Memory'));
  const off = makeWorkspace({ memory_max_bytes: 0 });
  withStore(off.root, {}, (s) => s.addMemory({ scope: 'global', text: 'Global rule' }));
  await runAgent(loadConfig(off.configPath), 'dev', 'Do it', { launch, stdout: sink(), stderr: sink() });
  assert.ok(!launch.calls[1].prompt.includes('# Memory'));
});

test('a recurring task prompt gets global, task, member, and project notes', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = withStore(root, {}, (s) => {
    syncConfigTasks(s, config);
    const t = s.getRecurringTask('audit');
    s.addMemory({ scope: 'global', text: 'Global rule' });
    s.addMemory({ scope: `task:${t.id}`, text: 'Audit fact' });
    s.addMemory({ scope: 'project:project-20', text: 'Project fact' });
    s.addMemory({ scope: 'task:rt-deadbeef', text: 'Other task' });
    s.addMemory({ scope: 'persona:dev', text: 'Persona habit' });
    return t;
  });
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'fine', findings: [] }) });
  await runRecurringTask(config, task, { tracker: fakeTracker(), which: () => '/bin/claude', launch, stdout: sink(), stderr: sink() });
  const { prompt } = launch.calls[0];
  assert.match(prompt, new RegExp(`# Memory\\n\\n- \\[project:project-20\\] Project fact\\n- \\[task:${task.id}\\] Audit fact\\n- \\[global\\] Global rule\\n`));
  assert.ok(!prompt.includes('Other task'));
  assert.ok(!prompt.includes('Persona habit'));
});

test('parseReport drops invalid scoped memory and keeps allowed entries', () => {
  const scopes = ['task:rt-a1b2c3d4', 'project:project-20'];
  const answer = (memory) => answerWith({ status: 'ok', summary: 's', findings: [], memory });
  assert.deepEqual(parseReport(answer([{ scope: 'task:rt-a1b2c3d4', text: 'Learned' }]), { memoryScopes: scopes }).memory,
    [{ scope: 'task:rt-a1b2c3d4', text: 'Learned' }]);
  const parsed = parseReport(answer([{ scope: 'global', text: 'x' }, { scope: 'task:rt-a1b2c3d4', text: 'Keep' },
    { scope: 'task:rt-deadbeef', text: 'x' }, { scope: 'task:rt-a1b2c3d4', text: ' ' }]), { memoryScopes: scopes });
  assert.deepEqual(parsed.memory, [{ scope: 'task:rt-a1b2c3d4', text: 'Keep' }]);
  assert.match(parsed.warning, /dropped 3 invalid memory entries/);
  assert.match(parseReport(answer('notes'), { memoryScopes: scopes }).warning, /dropped 1 invalid memory entries/);
});

test('memory from a recurring task report is saved, and dry run writes nothing', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = withStore(root, {}, (s) => { syncConfigTasks(s, config); return s.getRecurringTask('audit'); });
  const memory = [{ scope: `task:${task.id}`, text: 'The API is rate limited' }, { scope: 'project:project-20', text: 'Uses PHP 8' }];
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'fine', findings: [], memory }) });
  await runRecurringTask(config, task, { dryRun: true, tracker: fakeTracker(), which: () => '/bin/claude', launch, stdout: sink(), stderr: sink() });
  withStore(root, {}, (s) => assert.deepEqual(s.listMemory(), []));
  await runRecurringTask(config, task, { tracker: fakeTracker(), which: () => '/bin/claude', launch, stdout: sink(), stderr: sink() });
  withStore(root, {}, (s) => {
    const notes = s.listMemory();
    assert.deepEqual(notes.map((n) => [n.scope, n.text, n.author]).reverse(), [
      [`task:${task.id}`, 'The API is rate limited', `task:${task.id}`],
      ['project:project-20', 'Uses PHP 8', `task:${task.id}`],
    ]);
  });
});

test('a report with a disallowed memory scope logs a warning and saves no memory', async () => {
  const { root, configPath } = makeTaskWorkspace();
  const config = loadConfig(configPath);
  const task = withStore(root, {}, (s) => { syncConfigTasks(s, config); return s.getRecurringTask('audit'); });
  const tracker = fakeTracker();
  const launch = fakeLaunch({ answer: answerWith({ status: 'ok', summary: 'fine', findings: [], memory: [{ scope: 'global', text: 'x' }] }) });
  assert.equal(await runRecurringTask(config, task, { tracker, which: () => '/bin/claude', launch, stdout: sink(), stderr: sink() }), 0);
  assert.equal(tracker.reports()[0].status, 'ok');
  withStore(root, {}, (s) => {
    assert.deepEqual(s.listMemory(), []);
    assert.match(fs.readFileSync(path.join(s.listRuns({ kind: 'task' })[0].log_dir, 'agent.log'), 'utf8'), /dropped 1 invalid memory entries/);
  });
});

async function cli(root, ...argv) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(['memory', ...argv], { cwd: root, env: { USER: 'tester' }, stdout, stderr });
  return { code, out: stdout.text(), err: stderr.text() };
}

test('memory add, list, search and rm work from the CLI with --scope and --json', async () => {
  const { root } = makeWorkspace();
  const id = (await cli(root, 'add', 'Tests need the tunnel')).out.trim();
  assert.match(id, /^\d+$/);
  await cli(root, 'add', 'Audit runs weekly', '--scope', 'task:rt-a1b2c3d4', '--author', 'ana');
  const all = JSON.parse((await cli(root, 'list', '--json')).out);
  assert.deepEqual(all.map((n) => [n.scope, n.author]), [['task:rt-a1b2c3d4', 'ana'], ['global', 'tester']]);
  assert.match((await cli(root, 'list', '--scope', 'global')).out, new RegExp(`^#${id} \\[global\\] Tests need the tunnel \\(tester, `));
  assert.equal((await cli(root, 'list', '--limit', '1', '--json')).out.includes('Tests need'), false);
  const found = JSON.parse((await cli(root, 'search', 'tunnel', '--json')).out);
  assert.deepEqual(found.map((n) => n.text), ['Tests need the tunnel']);
  assert.equal((await cli(root, 'search', 'weekly', '--scope', 'global')).out, 'No notes.\n');
  assert.equal((await cli(root, 'rm', id)).out, `removed #${id}\n`);
  const missing = await cli(root, 'rm', id);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /memory note not found/);
});

test('memory usage errors exit 2 with a short message', async () => {
  const { root } = makeWorkspace();
  for (const argv of [[], ['nope'], ['add'], ['add', 'x', '--scope', 'team:x'], ['list', '--limit', '0'], ['rm', 'abc'], ['search', ' ']]) {
    const { code, err } = await cli(root, ...argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /^crewboss: error: .+\nRun crewboss --help for usage\.\n$/);
    assert.ok(!err.includes('commands:'), 'the full help is not printed');
  }
  assert.ok(!fs.existsSync(path.join(root, '.crewboss')), 'usage errors do not open the store');
});
