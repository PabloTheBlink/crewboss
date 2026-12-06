import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { loadConfig, loadPolicy } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { isDurableNote, memorySection } from '../src/memory.js';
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


test('a member can propose new text for its own role; it stays pending until approved or rejected', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev' }, at);
  const launch = fakeLaunch({
    answer: answerWith({
      summary: 'Checked status', messages: ['All good.'], status: 'active',
      role_proposal: { text: 'New instructions for Alice.' },
    }),
  });
  assert.equal(await runMember(f.config, team.lead, { store: f.db, clock, launch, stdout: sink() }), 0);

  const proposals = f.db.listRoleProposals({ memberId: team.lead.id });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, 'pending');
  assert.equal(proposals[0].text, 'New instructions for Alice.');

  const teamLaunch = fakeLaunch({ answer: answerWith({ summary: 'Reviewed', status: 'active' }) });
  assert.equal(await runTeam(f.config, team, { store: f.db, clock, launch: teamLaunch, stdout: sink() }), 0);
  assert.match(teamLaunch.calls[0].prompt, /# Pending role proposals/);
  assert.match(teamLaunch.calls[0].prompt, /crewboss proposal approve/);

  const stdout = sink(); const stderr = sink();
  assert.equal(await runCli(['member', 'proposals', 'Alice'], { cwd: f.root, store: f.db, stdout, stderr }), 0, stderr.text());
  assert.match(stdout.text(), /New instructions for Alice\./);

  // The persona file is untouched until approved.
  const personaPath = path.join(f.root, 'agents/dev.md');
  const before = fs.readFileSync(personaPath, 'utf8');
  assert.doesNotMatch(before, /New instructions for Alice/);

  const approveOut = sink();
  assert.equal(await runCli(['proposal', 'approve', String(proposals[0].id)],
    { cwd: f.root, store: f.db, stdout: approveOut, stderr: sink() }), 0);
  const after = fs.readFileSync(personaPath, 'utf8');
  assert.match(after, /New instructions for Alice\./);
  assert.match(after, /name: dev/); // front matter preserved
  assert.equal(f.db.getRoleProposal(proposals[0].id).status, 'approved');

  // Approving twice is a conflict; rejecting a pending one marks it rejected.
  assert.equal(await runCli(['proposal', 'approve', String(proposals[0].id)],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 1);

  const bob = f.db.createMember({ name: 'Bob', team_id: team.id }, at);
  const proposal2 = f.db.createRoleProposal({ member_id: bob.id, text: 'Be nicer.' }, at);
  assert.equal(await runCli(['proposal', 'reject', String(proposal2.id)],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 0);
  assert.equal(f.db.getRoleProposal(proposal2.id).status, 'rejected');
  f.db.close();
});

test('role proposals are refused for a member with no role or a mod-qualified role', async () => {
  const f = fixture();
  const bare = f.db.createMember({ name: 'Bare' }, at);
  const p1 = f.db.createRoleProposal({ member_id: bare.id, text: 'x' }, at);
  assert.equal(await runCli(['proposal', 'approve', String(p1.id)], { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 1);

  const modded = f.db.createMember({ name: 'Modded', role: 'alpha/artist' }, at);
  const p2 = f.db.createRoleProposal({ member_id: modded.id, text: 'x' }, at);
  const stderr = sink();
  assert.equal(await runCli(['proposal', 'approve', String(p2.id)], { cwd: f.root, store: f.db, stdout: sink(), stderr }), 1);
  assert.match(stderr.text(), /mod personas/);
  f.db.close();
});

test('role_proposal report contract requires an object with nonempty text', () => {
  assert.throws(() => parseReport(answerWith({ summary: 'ok', role_proposal: 'plain text' }), { kind: 'member' }),
    /role_proposal needs nonempty text/);
  assert.throws(() => parseReport(answerWith({ summary: 'ok', role_proposal: { text: '' } }), { kind: 'member' }),
    /role_proposal needs nonempty text/);
  assert.equal(parseReport(answerWith({ summary: 'ok', role_proposal: { text: 'Improve focus.' } }),
    { kind: 'member' }).role_proposal.text, 'Improve focus.');
});

test('a member round cannot approve its own proposal, while the team lead may decide a teammate proposal', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice', lead_role: 'dev' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const proposal = f.db.createRoleProposal({ member_id: bob.id, text: 'Work in small steps.' }, at);
  const bobRun = f.db.startRun({ kind: 'member', name: bob.name, memberId: bob.id, startedAt: at });
  const denied = sink();
  assert.equal(await runCli(['proposal', 'approve', String(proposal.id)], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: denied,
    env: { CREWBOSS_RUN_ID: String(bobRun) },
  }), 1);
  assert.match(denied.text(), /only the team lead or user/);
  assert.equal(f.db.getRoleProposal(proposal.id).status, 'pending');
  const leadRun = f.db.startRun({ kind: 'team', name: team.name, teamId: team.id,
    memberId: team.lead.id, startedAt: at });
  assert.equal(await runCli(['proposal', 'reject', String(proposal.id)], {
    cwd: f.root, store: f.db, stdout: sink(), stderr: sink(),
    env: { CREWBOSS_RUN_ID: String(leadRun) },
  }), 0);
  assert.equal(f.db.getRoleProposal(proposal.id).decided_by, `member:${team.lead.id}`);
  f.db.close();
});

test('approving a shared role forks the persona for the proposed member only', async () => {
  const f = fixture();
  const team = f.db.createTeam({ name: 'Ops', lead: 'Alice' }, at);
  const bob = f.db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, at);
  const cara = f.db.createMember({ name: 'Cara', team_id: team.id, role: 'dev' }, at);
  const source = path.join(f.root, 'agents/dev.md');
  const before = fs.readFileSync(source, 'utf8');
  const proposal = f.db.createRoleProposal({ member_id: bob.id, text: 'Focus on small diffs.' }, at);
  assert.equal(await runCli(['proposal', 'approve', String(proposal.id)],
    { cwd: f.root, store: f.db, stdout: sink(), stderr: sink() }), 0);
  assert.equal(fs.readFileSync(source, 'utf8'), before);
  assert.equal(f.db.getMember(cara.id).role, 'dev');
  assert.equal(f.db.getMember(bob.id).role, `dev-${bob.id}`);
  assert.match(fs.readFileSync(path.join(f.root, `agents/dev-${bob.id}.md`), 'utf8'), /Focus on small diffs/);
  f.db.close();
});
