import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
import { loadConfiguredPersona } from '../src/personas.js';
import { buildTeamPrompt, messageStyle } from '../src/prompts.js';
import { parseReport } from '../src/report-parser.js';
import { planSession, sayToMember, sayToTeam } from '../src/recurring.js';
import { runMember, runTeam } from '../src/round.js';
import { openStore } from '../src/store.js';
import { answerWith, fakeLaunch, makeWorkspace, runCli, sink } from './helpers.js';

const at = '2026-12-06T10:00:00.000Z';
const clock = () => Date.parse(at);

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  return { ...ws, config: loadConfig(ws.configPath), db: openStore(ws.root) };
}


function exportOps(f) {
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev', goal: 'Zero downtime' }, at);
  f.db.createMember({ name: 'Bob', team_id: team.id }, at);
  f.db.createTask({ title: 'Watch queue', goal: 'Drain the queue', member_id: team.lead.id, recurrence: 'adaptive' }, { now: at });
  f.db.createWatch({ team_id: team.id, name: 'Queue depth', command: 'true', metric: true }, at);
  f.db.addMemory({ scope: `team:${team.id}`, text: 'PREFERENCE: brief updates' });
  return team;
}

test('team export writes a mod-format folder, and team import into another workspace recreates the team, members, roles, tasks, and watches', async () => {
  const source = fixture();
  exportOps(source);

  const exportOut = sink();
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out', '--with-memory'],
    { cwd: source.root, store: source.db, stdout: exportOut, stderr: sink() }), 0, 'export');
  const outDir = path.join(source.root, 'out');
  assert.ok(fs.existsSync(path.join(outDir, 'team.json')));
  assert.ok(fs.existsSync(path.join(outDir, 'crewboss-mod.json')));
  assert.ok(fs.existsSync(path.join(outDir, 'personas/dev.md')));
  assert.ok(fs.existsSync(path.join(outDir, 'memory.json')));

  // A second export to the same (now non-empty) directory is refused.
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out'], { cwd: source.root, store: source.db, stdout: sink(), stderr: sink() }), 1);

  // Import into a different, fresh workspace: no team or member name clashes there.
  const target = fixture();
  const importOut = sink();
  assert.equal(await runCli(['team', 'import', outDir], { cwd: target.root, store: target.db, stdout: importOut, stderr: sink() }), 0, importOut.text());

  const imported = target.db.getTeam('Ops');
  assert.ok(imported);
  assert.equal(imported.goal, 'Zero downtime');
  assert.equal(imported.lead.role, 'dev');
  assert.equal(imported.lead.name, 'Alice');
  const members = target.db.listMembers({ teamId: imported.id });
  assert.equal(members.length, 2);
  assert.ok(members.some((m) => m.name === 'Bob'));
  const tasks = target.db.listTasks({ recurring: true, status: 'all', teamId: imported.id, includeRetired: false });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'Watch queue');
  const watches = target.db.listWatches({ teamId: imported.id });
  assert.equal(watches.length, 1);
  assert.equal(watches[0].metric, 1);
  assert.ok(target.db.listMemory({ scopes: [`team:${imported.id}`] }).some((n) => n.text === 'PREFERENCE: brief updates'));
  source.db.close();
  target.db.close();
});

test('team import refuses a team name clash unless --rename', async () => {
  const source = fixture();
  exportOps(source);
  const exportOut = sink();
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out'], { cwd: source.root, store: source.db, stdout: exportOut, stderr: sink() }), 0);
  const outDir = path.join(source.root, 'out');

  const target = fixture();
  target.db.createTeam({ name: 'Ops', lead: 'Zoe' }, at);

  assert.equal(await runCli(['team', 'import', outDir], { cwd: target.root, store: target.db, stdout: sink(), stderr: sink() }), 1);
  const renamedOut = sink();
  assert.equal(await runCli(['team', 'import', outDir, '--rename'],
    { cwd: target.root, store: target.db, stdout: renamedOut, stderr: sink() }), 0, renamedOut.text());
  assert.match(renamedOut.text(), /Ops \(2\)/);
  assert.ok(target.db.getTeam('Ops (2)'));
  source.db.close();
  target.db.close();
});

test('team import --rename resolves member and role name clashes without overwriting existing roles', async () => {
  const source = fixture();
  exportOps(source);
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out'],
    { cwd: source.root, store: source.db, stdout: sink(), stderr: sink() }), 0);
  const target = fixture();
  target.db.createTeam({ name: 'Ops', lead: 'Zoe' }, at);
  target.db.createMember({ name: 'Bob' }, at);
  const targetRole = path.join(target.root, 'agents/dev.md');
  fs.appendFileSync(targetRole, '\nExisting instructions.\n');
  const before = fs.readFileSync(targetRole, 'utf8');
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['team', 'import', path.join(source.root, 'out'), '--rename'],
    { cwd: target.root, store: target.db, stdout, stderr }), 0, stderr.text());
  const imported = target.db.getTeam('Ops (2)');
  assert.equal(imported.lead.role, 'ops-2-dev');
  assert.ok(target.db.getMember('Bob 2'));
  assert.equal(fs.readFileSync(targetRole, 'utf8'), before);
  source.db.close(); target.db.close();
});

test('mod add of an exported team imports its team data into the destination workspace', async () => {
  const source = fixture();
  exportOps(source);
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out'],
    { cwd: source.root, store: source.db, stdout: sink(), stderr: sink() }), 0);
  const exported = path.join(source.root, 'out');
  const target = fixture();
  const git = async (args) => {
    if (args[0] === 'clone') { fs.cpSync(exported, args.at(-1), { recursive: true }); return ''; }
    if (args[0] === 'rev-parse') return 'a'.repeat(40);
    if (args[0] === 'checkout') return '';
    throw new Error(`unexpected git ${args[0]}`);
  };
  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['mod', 'add', exported, '--yes'],
    { cwd: target.root, stdout, stderr, git }), 0, stderr.text());
  assert.match(stdout.text(), /Imported team Ops/);
  const imported = target.db.getTeam('Ops');
  assert.equal(imported.lead.name, 'Alice');
  assert.equal(target.db.listTasks({ recurring: true, teamId: imported.id }).length, 1);
  source.db.close(); target.db.close();
});

test('mod add refuses an exported team name clash before installing the mod', async () => {
  const source = fixture();
  exportOps(source);
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out'],
    { cwd: source.root, store: source.db, stdout: sink(), stderr: sink() }), 0);
  const exported = path.join(source.root, 'out');
  const target = fixture();
  target.db.createTeam({ name: 'Ops', lead: 'Zoe' }, at);
  const git = async (args) => {
    if (args[0] === 'clone') { fs.cpSync(exported, args.at(-1), { recursive: true }); return ''; }
    if (args[0] === 'rev-parse') return 'a'.repeat(40);
    if (args[0] === 'checkout') return '';
    throw new Error(`unexpected git ${args[0]}`);
  };
  const stderr = sink();
  assert.equal(await runCli(['mod', 'add', exported, '--yes'],
    { cwd: target.root, stdout: sink(), stderr, git }), 1);
  assert.match(stderr.text(), /team already exists: Ops/);
  assert.equal(fs.existsSync(path.join(target.root, '.crewboss/mods/ops')), false);
  assert.equal(JSON.parse(fs.readFileSync(target.configPath, 'utf8')).mods?.ops, undefined);
  source.db.close(); target.db.close();
});

test('team export bundles referenced skills into skills/<name> and declares skills in manifest; import copies them and handles conflicts with --rename', async () => {
  const source = fixture();
  fs.mkdirSync(path.join(source.root, 'skills/dummy/refs'), { recursive: true });
  fs.writeFileSync(path.join(source.root, 'skills/dummy/refs/guide.txt'), 'reference guide\n', 'utf8');
  exportOps(source);

  const outDir = path.join(source.root, 'out-skills');
  const exportOut = sink();
  assert.equal(await runCli(['team', 'export', 'Ops', '--dir', 'out-skills'],
    { cwd: source.root, store: source.db, stdout: exportOut, stderr: sink() }), 0);

  // Verify exported skill tree and manifest declaration.
  assert.ok(fs.existsSync(path.join(outDir, 'skills/dummy/SKILL.md')));
  assert.equal(fs.readFileSync(path.join(outDir, 'skills/dummy/refs/guide.txt'), 'utf8'), 'reference guide\n');
  const exportedManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'crewboss-mod.json'), 'utf8'));
  assert.equal(exportedManifest.skills, 'skills');

  // Fresh workspace without `dummy` skill receives it cleanly on import.
  const fresh = fixture();
  fs.rmSync(path.join(fresh.root, 'skills/dummy'), { recursive: true, force: true });
  const freshErr = sink();
  assert.equal(await runCli(['team', 'import', outDir],
    { cwd: fresh.root, store: fresh.db, stdout: sink(), stderr: freshErr }), 0, freshErr.text());
  assert.equal(fs.readFileSync(path.join(fresh.root, 'skills/dummy/refs/guide.txt'), 'utf8'), 'reference guide\n');

  // Workspace with a DIFFERENT `dummy` skill rejects import without --rename.
  const conflictTarget = fixture();
  fs.writeFileSync(
    path.join(conflictTarget.root, 'skills/dummy/SKILL.md'),
    '---\nname: dummy\ndescription: Local different skill.\n---\nLocal body.\n',
    'utf8',
  );
  const originalLocalSkill = fs.readFileSync(path.join(conflictTarget.root, 'skills/dummy/SKILL.md'), 'utf8');
  const conflictErr = sink();
  assert.equal(await runCli(['team', 'import', outDir],
    { cwd: conflictTarget.root, store: conflictTarget.db, stdout: sink(), stderr: conflictErr }), 1);
  assert.match(conflictErr.text(), /skill already exists with different content: dummy/);
  assert.equal(conflictTarget.db.getTeam('Ops'), null);

  // With --rename, conflicting skill is renamed (updating SKILL.md front matter `name`) and persona references the renamed skill.
  const renameErr = sink();
  assert.equal(await runCli(['team', 'import', outDir, '--rename'],
    { cwd: conflictTarget.root, store: conflictTarget.db, stdout: sink(), stderr: renameErr }), 0, renameErr.text());
  assert.equal(fs.readFileSync(path.join(conflictTarget.root, 'skills/dummy/SKILL.md'), 'utf8'), originalLocalSkill);
  assert.ok(fs.existsSync(path.join(conflictTarget.root, 'skills/ops-dummy/SKILL.md')));
  assert.match(fs.readFileSync(path.join(conflictTarget.root, 'skills/ops-dummy/SKILL.md'), 'utf8'), /^name: ops-dummy$/m);
  assert.equal(fs.readFileSync(path.join(conflictTarget.root, 'skills/ops-dummy/refs/guide.txt'), 'utf8'), 'reference guide\n');
  const importedTeam = conflictTarget.db.getTeam('Ops');
  assert.equal(importedTeam.lead.role, 'ops-dev');
  assert.match(fs.readFileSync(path.join(conflictTarget.root, 'agents/ops-dev.md'), 'utf8'), /- ops-dummy/);
  const reloadedRole = loadConfiguredPersona(loadConfig(conflictTarget.configPath), importedTeam.lead.role);
  assert.deepEqual(reloadedRole.skills.map((s) => s.name), ['ops-dummy']);

  source.db.close();
  fresh.db.close();
  conflictTarget.db.close();
});
