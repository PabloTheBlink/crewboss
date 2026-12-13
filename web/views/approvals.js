/**
 * Purpose-built Approvals page and reusable pending-approval banner for Run and Conversation views.
 * Updates live via SSE `approval` events and enforces viewer role permissions.
 */
import { canUseOperation } from '../auth.js';
import { clearEl, el } from '../forms.js';

function badgeClass(status) {
  if (status === 'approved') return 'badge badge-ok';
  if (status === 'denied') return 'badge badge-danger';
  return 'badge badge-warn';
}

function renderApprovalItem(approval, { api, answerOp, canAnswer, onAnswered, onError, compact = false }) {
  const noteInput = approval.status === 'pending' && !compact
    ? el('input', {
      type: 'text',
      className: 'input input-sm',
      placeholder: 'Optional note…',
      'aria-label': `Decision note for approval #${approval.id}`,
      disabled: !canAnswer,
    })
    : null;

  const answer = async (approve) => {
    if (!answerOp || !canAnswer) return;
    approveBtn.disabled = true;
    denyBtn.disabled = true;
    try {
      const note = noteInput?.value.trim();
      const updated = await api.callOperation(answerOp, {
        id: approval.id,
        approve,
        ...(note ? { note } : {}),
      });
      onAnswered?.(updated);
    } catch (err) {
      onError?.(err.message ?? String(err));
      approveBtn.disabled = !canAnswer;
      denyBtn.disabled = !canAnswer;
    }
  };

  const approveBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-primary',
    textContent: 'Approve',
    disabled: !canAnswer,
    title: canAnswer ? 'Approve this action' : 'Requires operator role',
    onClick: () => answer(true),
  });
  const denyBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-danger',
    textContent: 'Deny',
    disabled: !canAnswer,
    title: canAnswer ? 'Deny this action' : 'Requires operator role',
    onClick: () => answer(false),
  });

  const metaParts = [];
  if (approval.run_id) {
    metaParts.push(el('a', { href: `#/run/${approval.run_id}`, textContent: `Run #${approval.run_id}` }));
  }
  if (approval.team?.name) metaParts.push(`Team: ${approval.team.name}`);
  if (approval.status === 'pending' && approval.expires_at) {
    metaParts.push(`Expires ${approval.expires_at}`);
  } else if (approval.decided_by) {
    metaParts.push(`Decided by ${approval.decided_by}${approval.note ? ` — ${approval.note}` : ''}`);
  }

  return el('div', { className: compact ? 'approval-banner-item' : 'approval-row card' },
    el('div', { className: 'page-header' },
      el('div', { className: 'inline-actions' },
        el('strong', { textContent: `#${approval.id}` }),
        el('span', { className: badgeClass(approval.status), textContent: approval.status }),
        el('code', { className: 'mono', textContent: approval.action }),
      ),
      approval.status === 'pending'
        ? el('div', { className: 'inline-actions' }, noteInput, approveBtn, denyBtn)
        : null,
    ),
    approval.detail
      ? el('pre', { className: 'code-block small', textContent: approval.detail })
      : null,
    metaParts.length
      ? el('p', { className: 'muted small' }, ...metaParts.flatMap((part, i) => (i > 0 ? [' · ', part] : [part])))
      : null,
  );
}

/**
 * Reusable live-updating pending-approvals banner for Run detail and Conversation views.
 * Filters by `runId` or `teamId` when provided.
 */
export function createApprovalBanner({ model, api, stream, viewer, runId = null, getTeamId = null }) {
  const listOp = model.operationsByMcp.get('approval_list');
  const answerOp = model.operationsByMcp.get('approval_answer');
  const canAnswer = canUseOperation(answerOp, viewer?.role ?? 'read');

  const container = el('section', { className: 'approval-banner card', role: 'region', 'aria-label': 'Pending approvals', hidden: true });
  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const listHost = el('div', { className: 'view-stack' });
  container.append(
    el('h2', { className: 'section-title', textContent: 'Pending approval required' }),
    errorBox,
    listHost,
  );

  let disposed = false;
  let pending = [];

  const matchesScope = (a) => {
    if (a.status !== 'pending') return false;
    if (runId !== null && a.run_id !== runId) return false;
    const teamId = typeof getTeamId === 'function' ? getTeamId() : null;
    if (teamId && a.team?.id && a.team.id !== teamId) return false;
    return true;
  };

  const render = () => {
    if (disposed) return;
    const visible = pending.filter(matchesScope);
    clearEl(listHost);
    container.hidden = visible.length === 0;
    for (const item of visible) {
      listHost.appendChild(renderApprovalItem(item, {
        api,
        answerOp,
        canAnswer,
        compact: true,
        onAnswered: (updated) => {
          pending = pending.filter((p) => p.id !== updated.id);
          render();
        },
        onError: (msg) => {
          errorBox.textContent = msg;
          errorBox.hidden = false;
        },
      }));
    }
  };

  const refresh = async () => {
    if (disposed || !listOp) return;
    try {
      const args = { status: 'pending', ...(runId !== null ? { run_id: runId } : {}) };
      pending = await api.callOperation(listOp, args);
      render();
    } catch {
      // Non-fatal banner refresh error.
    }
  };

  const unsub = stream?.subscribe?.('approval', (ev) => {
    if (disposed || !ev) return;
    pending = pending.filter((p) => p.id !== ev.id);
    if (ev.status === 'pending') pending.unshift(ev);
    render();
  });

  refresh();

  return {
    element: container,
    refresh,
    rerender: render,
    cleanup: () => {
      disposed = true;
      unsub?.();
    },
  };
}

/** Purpose-built Approvals page listing pending/approved/denied requests with live SSE updates. */
export function renderApprovalsView({ model, api, stream, viewer }) {
  const listOp = model.operationsByMcp.get('approval_list');
  const answerOp = model.operationsByMcp.get('approval_answer');
  const canAnswer = canUseOperation(answerOp, viewer?.role ?? 'read');

  const root = el('div', { className: 'view-stack' });
  const statusFilter = el('select', { id: 'approvals-status-filter', className: 'input input-sm', 'aria-label': 'Filter by status' },
    el('option', { value: 'pending', textContent: 'Pending', selected: true }),
    el('option', { value: 'all', textContent: 'All' }),
    el('option', { value: 'approved', textContent: 'Approved' }),
    el('option', { value: 'denied', textContent: 'Denied' }),
  );
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });

  root.appendChild(el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Approvals' }),
      el('p', { className: 'muted small', textContent: 'Review and answer pending approval requests from agents.' }),
    ),
    el('div', { className: 'inline-actions' }, statusFilter, refreshBtn),
  ));

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const listHost = el('div', { className: 'view-stack', 'aria-live': 'polite' });
  root.append(errorBox, listHost);

  let disposed = false;
  let items = [];

  const renderList = () => {
    clearEl(listHost);
    if (!items.length) {
      listHost.appendChild(el('p', { className: 'muted', textContent: `No ${statusFilter.value === 'all' ? '' : `${statusFilter.value} `}approvals.` }));
      return;
    }
    for (const item of items) {
      listHost.appendChild(renderApprovalItem(item, {
        api,
        answerOp,
        canAnswer,
        onAnswered: () => load(),
        onError: (msg) => {
          errorBox.textContent = msg;
          errorBox.hidden = false;
        },
      }));
    }
  };

  const load = async () => {
    if (disposed || !listOp) return;
    errorBox.hidden = true;
    try {
      items = await api.callOperation(listOp, { status: statusFilter.value });
      if (!disposed) renderList();
    } catch (err) {
      if (!disposed) {
        errorBox.textContent = err.message ?? String(err);
        errorBox.hidden = false;
      }
    }
  };

  statusFilter.addEventListener('change', load);
  refreshBtn.addEventListener('click', load);
  const unsub = stream?.subscribe?.('approval', () => { if (!disposed) load(); });
  load();

  return {
    element: root,
    cleanup: () => {
      disposed = true;
      unsub?.();
    },
  };
}
