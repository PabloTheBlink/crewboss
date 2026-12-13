/** Approval request lifecycle operations for risky actions (shared across CLI, MCP, and HTTP). */
import { APPROVAL_STATUSES } from '../store.js';
import { bool, conflict, id, limit, notFound, num, parseIntParam, schema, str, text } from './schema.js';

const APPROVAL_FILTER_STATUSES = [...APPROVAL_STATUSES, 'all'];
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_POLL_INTERVAL_MS = 250;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowMs(ctx) {
  const value = ctx.clock ? ctx.clock() : Date.now();
  return value instanceof Date ? value.getTime() : Number(value);
}

function formatApprovalLine(a) {
  const runPart = a.run_id ? ` run#${a.run_id}` : '';
  const decided = a.decided_by ? ` by ${a.decided_by}` : '';
  const note = a.note ? ` (${a.note})` : '';
  return `#${a.id} [${a.status}]${runPart} ${a.action}${decided}${note}\n`;
}

function formatApprovalDetail(a) {
  const lines = [
    `Approval #${a.id} [${a.status}]`,
    `Action: ${a.action}`,
    ...(a.run_id ? [`Run: #${a.run_id}${a.run_name ? ` (${a.run_name})` : ''}`] : []),
    ...(a.team ? [`Team: ${a.team.name}`] : []),
    ...(a.detail ? [`Detail: ${a.detail}`] : []),
    `Created: ${a.created_at}`,
    `Expires: ${a.expires_at}`,
    ...(a.decided_at ? [`Decided: ${a.decided_at} by ${a.decided_by ?? 'unknown'}`] : []),
    ...(a.note ? [`Note: ${a.note}`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

export const APPROVAL_OPERATIONS = [
  {
    name: 'approval.request',
    mcp: 'approval_request',
    group: 'approval',
    description: 'Request operator approval for a risky action; long-polls until answered, expired, or wait timeout elapses.',
    inputSchema: schema({
      run_id: num('Optional run ID (defaults to CREWBOSS_RUN_ID if set).', { minimum: 1 }),
      action: text,
      detail: str('Optional detail or tool parameters for the action.'),
      timeout_seconds: num('Max seconds to wait for an answer before returning pending (0 = return immediately).', { minimum: 0, maximum: 86400 }),
    }, ['action']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    http: { method: 'POST', path: '/api/approvals', status: 201 },
    cli: {
      words: 'approval request',
      positionals: ['action'],
      format: formatApprovalDetail,
    },
    async handler(ctx, a) {
      const envRunId = ctx.env?.CREWBOSS_RUN_ID && /^[1-9][0-9]*$/.test(String(ctx.env.CREWBOSS_RUN_ID))
        ? Number(ctx.env.CREWBOSS_RUN_ID)
        : null;
      const runId = a.run_id ?? envRunId;
      const startMs = nowMs(ctx);
      const expiryMinutes = ctx.config?.policy?.approvalTimeoutMinutes ?? 30;
      const expiresAt = new Date(startMs + expiryMinutes * 60_000).toISOString();
      const created = ctx.store.createApproval({
        runId,
        action: a.action,
        detail: a.detail ?? '',
        expiresAt,
      }, new Date(startMs).toISOString());

      const waitMs = a.timeout_seconds !== undefined
        ? a.timeout_seconds * 1000
        : (ctx.approvalPollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_SECONDS * 1000);
      if (waitMs <= 0) return created;

      const sleep = ctx.sleep ?? defaultSleep;
      const pollIntervalMs = ctx.approvalPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const deadlineMs = Math.min(startMs + waitMs, Date.parse(expiresAt));
      let current = created;
      while (current.status === 'pending') {
        const currentMs = nowMs(ctx);
        if (currentMs >= deadlineMs) {
          current = ctx.store.getApproval(created.id, new Date(currentMs).toISOString()) ?? current;
          break;
        }
        const remaining = Math.max(1, Math.min(pollIntervalMs, deadlineMs - currentMs));
        await sleep(remaining);
        if (ctx.store.closed) break;
        const afterMs = nowMs(ctx);
        current = ctx.store.getApproval(created.id, new Date(afterMs).toISOString()) ?? current;
      }
      return current;
    },
  },
  {
    name: 'approval.answer',
    mcp: 'approval_answer',
    group: 'approval',
    description: 'Approve or deny a pending approval request.',
    inputSchema: schema({
      id,
      approve: bool('True to approve, false to deny.'),
      note: str('Optional decision note.'),
    }, ['id', 'approve']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'POST',
      path: '/api/approvals/:id/answer',
      paramPatterns: { id: '[0-9]+' },
      input: ([approvalId], _, body) => ({ ...body, id: parseIntParam(approvalId, 'id') }),
    },
    cli: {
      words: 'approval answer',
      positionals: ['id'],
      boolPairs: { approve: ['approve', 'deny'] },
      format: formatApprovalDetail,
    },
    handler(ctx, a) {
      const decidedBy = ctx.actor?.authenticated ? ctx.actor.name : (ctx.actor?.name ?? 'user');
      try {
        return ctx.store.answerApproval(a.id, {
          approve: a.approve,
          note: a.note ?? '',
          decidedBy,
        }, ctx.nowIso);
      } catch (err) {
        if (/not found/.test(err.message)) throw notFound(err.message);
        if (/already /.test(err.message)) throw conflict(err.message);
        throw err;
      }
    },
  },
  {
    name: 'approval.list',
    mcp: 'approval_list',
    group: 'approval',
    view: 'list',
    description: 'List approval requests, optionally filtered by status or run ID.',
    inputSchema: schema({
      status: str('Filter by status.', { enum: APPROVAL_FILTER_STATUSES }),
      run_id: id,
      limit,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/approvals' },
    cli: {
      words: 'approval list',
      positionals: [],
      format: (rows) => (rows.length ? rows.map(formatApprovalLine).join('') : 'No approvals.\n'),
    },
    handler(ctx, a) {
      return ctx.store.listApprovals({
        status: a.status ?? 'all',
        runId: a.run_id ?? null,
        limit: a.limit ?? 100,
      }, ctx.nowIso);
    },
  },
  {
    name: 'approval.show',
    mcp: 'approval_show',
    group: 'approval',
    view: 'detail',
    description: 'Show one approval request.',
    inputSchema: schema({ id }, ['id']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/approvals/:id',
      paramPatterns: { id: '[0-9]+' },
      input: ([approvalId]) => ({ id: parseIntParam(approvalId, 'id') }),
    },
    cli: {
      words: 'approval show',
      positionals: ['id'],
      format: formatApprovalDetail,
    },
    handler(ctx, a) {
      const approval = ctx.store.getApproval(a.id, ctx.nowIso);
      if (!approval) throw notFound(`approval not found: ${a.id}`);
      return approval;
    },
  },
];
