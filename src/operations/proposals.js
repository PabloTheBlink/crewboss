/** Role improvement proposals: a member may propose new text for its own role file; a lead or the user decides. */
import fs from 'node:fs';
import path from 'node:path';

import { isFile } from '../fsutil.js';
import { loadConfiguredPersona, writePersonaBody } from '../personas.js';
import { resolveMember } from '../recurring.js';
import {
  badRequest, conflict, notFound, num, OperationError, schema, str,
} from './schema.js';

const proposalId = num('Proposal ID.', { minimum: 1 });

function needMember(db, ref) {
  try { return resolveMember(db, ref); }
  catch (err) { throw notFound(err.message); }
}

function needProposal(db, id) {
  const proposal = db.getRoleProposal(id);
  if (!proposal) throw notFound(`proposal not found: ${id}`);
  return proposal;
}

function needPending(proposal) {
  if (proposal.status !== 'pending') throw conflict(`proposal ${proposal.id} is already ${proposal.status}`);
  return proposal;
}

function decisionActor(ctx, proposal) {
  const runId = ctx.env?.CREWBOSS_RUN_ID;
  if (!runId) return ctx.actor?.authenticated ? ctx.actor.name : 'user';
  const run = ctx.store.getRun(Number(runId));
  const member = ctx.store.getMember(proposal.member_id);
  const lead = member?.team_id ? ctx.store.getTeamLead(member.team_id) : null;
  if (!run || !lead || run.member_id !== lead.id || run.member_id === member.id
    || !['team', 'member'].includes(run.kind) || (run.kind === 'team' && run.team_id !== member.team_id)) {
    throw new OperationError(403, 'only the team lead or user may decide a role proposal');
  }
  return `member:${lead.id}`;
}

function formatProposal(p) {
  return `#${p.id} [${p.status}] ${p.member_name ?? p.member_id}: ${p.text}\n`;
}

export const PROPOSAL_OPERATIONS = [
  {
    name: 'member.proposals',
    mcp: 'member_proposals',
    group: 'proposal',
    view: 'list',
    description: "List a member's role improvement proposals.",
    inputSchema: schema({ id: str('Member ID or name.') }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/members/:id/proposals', input: ([id]) => ({ id }) },
    cli: {
      words: 'member proposals',
      positionals: ['id'],
      format: (rows) => (rows.length ? rows.map(formatProposal).join('') : 'No proposals.\n'),
    },
    handler: (ctx, a) => ctx.store.listRoleProposals({ memberId: needMember(ctx.store, a.id).id }),
  },
  {
    name: 'proposal.approve',
    mcp: 'proposal_approve',
    group: 'proposal',
    description: "Approve a pending role proposal: write its text to the member's role file (workspace personas only).",
    inputSchema: schema({ id: proposalId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/proposals/:id/approve', input: ([id]) => ({ id: Number(id) }) },
    cli: { words: 'proposal approve', positionals: ['id'], format: formatProposal },
    handler(ctx, a) {
      const proposal = needPending(needProposal(ctx.store, a.id));
      const decidedBy = decisionActor(ctx, proposal);
      const member = ctx.store.getMember(proposal.member_id);
      if (!member) throw notFound(`member not found: ${proposal.member_id}`);
      if (!member.role) throw badRequest(`member ${member.name} has no role to update`);
      if (member.role.includes('/')) {
        throw badRequest('role proposals can only be applied to workspace personas, not mod personas');
      }
      const file = path.join(ctx.config.personasDir, `${member.role}.md`);
      if (!isFile(file)) throw badRequest(`persona file not found: ${file}`);
      const shared = ctx.store.listMembers().some((other) => other.id !== member.id && other.role === member.role);
      const role = shared ? `${member.role}-${member.id}` : member.role;
      const target = shared ? path.join(ctx.config.personasDir, `${role}.md`) : file;
      if (shared && fs.existsSync(target)) throw conflict(`member role file already exists: ${target}`);
      const original = fs.readFileSync(file, 'utf8');
      if (shared) fs.copyFileSync(file, target);
      try {
        writePersonaBody(target, proposal.text);
        loadConfiguredPersona(ctx.config, role);
        if (shared) ctx.store.updateMember(member.id, { role }, ctx.nowIso);
      } catch (err) {
        if (shared) fs.rmSync(target, { force: true });
        else fs.writeFileSync(file, original, 'utf8');
        throw badRequest(`proposed role text is invalid: ${err.message}`);
      }
      return ctx.store.decideRoleProposal(a.id, 'approved', { decidedBy, now: ctx.nowIso });
    },
  },
  {
    name: 'proposal.reject',
    mcp: 'proposal_reject',
    group: 'proposal',
    description: 'Reject a pending role proposal.',
    inputSchema: schema({ id: proposalId }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: { method: 'POST', path: '/api/proposals/:id/reject', input: ([id]) => ({ id: Number(id) }) },
    cli: { words: 'proposal reject', positionals: ['id'], format: formatProposal },
    handler(ctx, a) {
      const proposal = needPending(needProposal(ctx.store, a.id));
      const decidedBy = decisionActor(ctx, proposal);
      return ctx.store.decideRoleProposal(a.id, 'rejected', { decidedBy, now: ctx.nowIso });
    },
  },
];
