/**
 * Schema-driven group list, detail, and operation runner views.
 * Every group and operation in /api/schema works here with zero hand-written wiring.
 */
import { canUseOperation } from '../auth.js';
import {
  clearEl,
  confirmDestructive,
  el,
  renderDataTable,
  renderDefinitionList,
  renderJsonResult,
  renderOperationForm,
} from '../forms.js';
import { coerceFieldValue, describeOperationTarget, detailOpForList, extractItemId } from '../schema.js';

/** Pure helper: collapse list filters into a disclosure by default on narrow screens unless fields are required. */
export function shouldCollapseFilters({ narrow = false, hasRequiredFields = false } = {}) {
  return Boolean(narrow && !hasRequiredFields);
}

function isNarrowScreen() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 767px)').matches
    : false;
}

function detailHrefFor(group, detailOp, itemId) {
  if (itemId === null || itemId === undefined || !detailOp) return null;
  const encoded = encodeURIComponent(String(itemId));
  if (group.id === 'run' && detailOp.mcp === 'run_show') return `#/run/${encoded}`;
  const base = `#/group/${encodeURIComponent(group.id)}/detail/${encoded}`;
  if (group.primaryDetail && detailOp !== group.primaryDetail) {
    return `${base}?op=${encodeURIComponent(detailOp.mcp)}`;
  }
  return base;
}

function buildQuickActionButton(op, itemId, { api, viewerRole = 'owner', onDone, onError }) {
  const allowed = canUseOperation(op, viewerRole);
  const btn = el('button', {
    type: 'button',
    className: op.destructive ? 'btn btn-sm btn-danger' : 'btn btn-sm',
    textContent: op.label,
    disabled: !allowed,
    title: allowed ? null : `Requires role: ${op.role ?? 'operator'}`,
    onClick: async () => {
      if (!allowed) return;
      const idField = op.fields.find((f) => f.name === op.idParam);
      const coerced = idField ? coerceFieldValue(idField, itemId) : { include: true, value: itemId, error: null };
      if (coerced.error) {
        onError(coerced.error);
        return;
      }
      const values = { [op.idParam]: coerced.value };
      if (op.destructive) {
        const ok = await confirmDestructive({
          title: `Confirm ${op.name}`,
          target: describeOperationTarget(op, values),
          description: op.description,
          confirmLabel: op.label,
        });
        if (!ok) return;
      }
      btn.disabled = true;
      try {
        const res = await api.callOperation(op, values);
        await onDone(res);
      } catch (err) {
        onError(err.message ?? String(err));
      } finally {
        btn.disabled = false;
      }
    },
  });
  return btn;
}

/** Render any registry operations not handled by a purpose-built view. */
export function renderExtraOperationsSection({ operations, api, viewerRole = 'owner', title = 'Other operations', onDone = null }) {
  if (!operations.length) return null;
  const section = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: title }),
  );
  for (const op of operations) {
    const allowed = canUseOperation(op, viewerRole);
    const details = el('details', { className: 'op-card' },
      el('summary', { className: 'op-summary' },
        el('span', { className: 'op-name', textContent: op.label }),
        el('span', { className: 'op-meta mono', textContent: op.http ? `${op.http.method} ${op.http.path}` : op.mcp }),
        op.destructive ? el('span', { className: 'badge badge-danger', textContent: 'destructive' }) : null,
        op.readOnly ? el('span', { className: 'badge badge-neutral', textContent: 'read-only' }) : null,
        !allowed ? el('span', { className: 'badge badge-neutral', textContent: `${op.role ?? 'operator'} required` }) : null,
      ),
      el('div', { className: 'op-body' },
        op.description ? el('p', { className: 'muted small', textContent: op.description }) : null,
        renderOperationForm(op, { api, disabled: !allowed, onSuccess: onDone }),
      ),
    );
    section.appendChild(details);
  }
  return section;
}

export function renderGroupView({ group, api, viewer = null, navigate, activeListMcp = null }) {
  const viewerRole = viewer?.role ?? 'owner';
  const root = el('div', { className: 'view-stack' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: group.label }),
      el('p', { className: 'muted small', textContent: `${group.operations.length} operation${group.operations.length === 1 ? '' : 's'} from registry` }),
    ),
    group.id === 'team'
      ? el('a', { href: '#/chat', className: 'btn btn-primary', textContent: 'Team conversation' })
      : null,
  );
  root.appendChild(header);

  const statusBanner = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  root.appendChild(statusBanner);

  const showError = (msg) => {
    statusBanner.textContent = msg;
    statusBanner.hidden = !msg;
  };

  let currentListOp = group.lists.find((op) => op.mcp === activeListMcp) ?? group.primaryList ?? null;
  let reloadList = async () => {};

  if (group.lists.length) {
    const listCard = el('section', { className: 'card' });
    const tabBar = group.lists.length > 1 ? el('div', { className: 'tabs', role: 'tablist' }) : null;
    const filterHost = el('div', { className: 'filter-host' });
    const tableHost = el('div', { className: 'table-host', 'aria-live': 'polite' });

    let lastFilterValues = {};

    const renderListResult = (rows) => {
      clearEl(tableHost);
      const isPrimary = currentListOp === group.primaryList;
      const singleIdWrites = !group.primaryDetail
        ? group.writes.filter((w) => w.idParam && w.fields.length === 1)
        : [];

      const extraActions = (group.id === 'team' && isPrimary)
        ? (row, itemId) => (itemId !== null
          ? [
            el('a', { href: `#/chat/t/${encodeURIComponent(`team:${itemId}`)}`, className: 'btn btn-sm', textContent: 'Chat' }),
          ]
          : null)
        : singleIdWrites.length
          ? (row, itemId) => {
            if (itemId === null) return null;
            return singleIdWrites.map((w) => buildQuickActionButton(w, itemId, {
              api,
              viewerRole,
              onDone: async () => { await reloadList(); },
              onError: showError,
            }));
          }
          : null;

      const detailOp = detailOpForList(group, currentListOp);
      const rowHref = detailOp
        ? (row, itemId) => {
          const id = extractItemId(row, detailOp) ?? itemId;
          return detailHrefFor(group, detailOp, id);
        }
        : null;

      if (Array.isArray(rows)) {
        tableHost.appendChild(renderDataTable(rows, { detailOp, rowHref, extraActions }));
      } else {
        tableHost.appendChild(renderJsonResult(rows));
      }
    };

    const loadList = async (values = {}) => {
      lastFilterValues = values;
      showError('');
      clearEl(tableHost);
      tableHost.appendChild(el('p', { className: 'muted', textContent: 'Loading…' }));
      try {
        const data = await api.callOperation(currentListOp, values);
        renderListResult(data);
      } catch (err) {
        clearEl(tableHost);
        showError(err.message ?? String(err));
      }
    };

    reloadList = () => loadList(lastFilterValues);

    const mountActiveList = () => {
      clearEl(filterHost);
      clearEl(tableHost);
      if (tabBar) {
        clearEl(tabBar);
        for (const op of group.lists) {
          const active = op === currentListOp;
          tabBar.appendChild(el('button', {
            type: 'button',
            role: 'tab',
            className: active ? 'tab tab-active' : 'tab',
            'aria-selected': active ? 'true' : 'false',
            textContent: op.label,
            onClick: () => {
              currentListOp = op;
              mountActiveList();
            },
          }));
        }
      }

      if (currentListOp.description) {
        filterHost.appendChild(el('p', { className: 'muted small', textContent: currentListOp.description }));
      }

      if (currentListOp.fields.length) {
        const filterForm = renderOperationForm(currentListOp, {
          api,
          compact: true,
          submitLabel: 'Run',
          showResult: false,
          onSuccess: (data, values) => {
            lastFilterValues = values;
            renderListResult(data);
          },
        });
        const collapsed = shouldCollapseFilters({
          narrow: isNarrowScreen(),
          hasRequiredFields: currentListOp.requiredFields.length > 0,
        });
        const disclosure = el('details', {
          className: 'filters-disclosure',
          open: !collapsed,
        },
        el('summary', { className: 'filters-summary', textContent: 'Filters' }),
        el('div', { className: 'filters-body' }, filterForm));
        filterHost.appendChild(disclosure);
      } else {
        const refreshBar = el('div', { className: 'inline-actions' },
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            textContent: 'Run',
            onClick: () => loadList({}),
          }),
        );
        filterHost.appendChild(refreshBar);
      }

      if (currentListOp.requiredFields.length === 0) {
        loadList({});
      } else {
        tableHost.appendChild(el('p', { className: 'muted small', textContent: 'Fill required fields above and click Run.' }));
      }
    };

    if (tabBar) listCard.appendChild(tabBar);
    listCard.append(filterHost, tableHost);
    root.appendChild(listCard);
    mountActiveList();
  }

  // Standalone read operations (not already covered by lists).
  const listSet = new Set(group.lists);
  const standaloneReads = group.reads.filter((op) => !listSet.has(op));
  if (standaloneReads.length) {
    const readSection = renderExtraOperationsSection({
      operations: standaloneReads,
      api,
      viewerRole,
      title: 'Read operations',
    });
    if (readSection) root.appendChild(readSection);
  }

  // Write operations generated from inputSchema.
  if (group.writes.length) {
    const writeSection = renderExtraOperationsSection({
      operations: group.writes,
      api,
      viewerRole,
      title: 'Actions',
      onDone: async () => {
        if (currentListOp && currentListOp.requiredFields.length === 0) {
          await reloadList();
        }
      },
    });
    if (writeSection) root.appendChild(writeSection);
  }

  return { element: root, cleanup: () => {} };
}

export function renderDetailView({ group, detailOp, itemId, api, viewer = null, navigate }) {
  const viewerRole = viewer?.role ?? 'owner';
  const root = el('div', { className: 'view-stack' });
  const backLink = el('a', {
    href: `#/group/${encodeURIComponent(group.id)}`,
    className: 'back-link',
    textContent: `← Back to ${group.label}`,
  });

  const titleNode = el('h1', { className: 'page-title', textContent: `${group.label} · ${itemId}` });
  const headerActions = el('div', { className: 'inline-actions' });
  if (group.id === 'team') {
    headerActions.appendChild(el('a', {
      href: `#/chat/t/${encodeURIComponent(`team:${itemId}`)}`,
      className: 'btn btn-primary',
      textContent: 'Open conversation',
    }));
  }

  root.append(
    backLink,
    el('div', { className: 'page-header' }, titleNode, headerActions),
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const actionResult = el('div', { className: 'alert alert-ok', 'aria-live': 'polite', hidden: true });
  const actionBar = el('div', { className: 'action-bar' });
  const activeFormHost = el('div', { className: 'active-form-host', hidden: true });
  const detailHost = el('section', { className: 'card', 'aria-live': 'polite' },
    el('p', { className: 'muted', textContent: 'Loading…' }),
  );

  root.append(errorBox, actionResult, actionBar, activeFormHost, detailHost);

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  };
  const showNotice = (msg) => {
    actionResult.textContent = msg;
    actionResult.hidden = !msg;
  };

  let currentItem = null;

  const loadDetail = async () => {
    showError('');
    const idField = detailOp.fields.find((f) => f.name === detailOp.idParam);
    const coerced = idField ? coerceFieldValue(idField, itemId) : { include: true, value: itemId, error: null };
    if (coerced.error) {
      showError(coerced.error);
      return;
    }
    try {
      const data = await api.callOperation(detailOp, { [detailOp.idParam]: coerced.value });
      currentItem = data;
      const headingText = data?.name ?? data?.title ?? itemId;
      titleNode.textContent = `${group.label}: ${headingText}`;
      clearEl(detailHost);
      detailHost.appendChild(renderDefinitionList(data, {
        linkNestedRun: (runId) => `#/run/${encodeURIComponent(String(runId))}`,
      }));
    } catch (err) {
      clearEl(detailHost);
      showError(err.message ?? String(err));
    }
  };

  // Prefilled write actions for this group item.
  const idParam = detailOp.idParam;
  for (const writeOp of group.itemWrites) {
    const paramName = writeOp.fields.some((f) => f.name === idParam) ? idParam : writeOp.idParam;
    const extraFields = writeOp.fields.filter((f) => f.name !== paramName);
    const isDirect = extraFields.length === 0;

    const allowed = canUseOperation(writeOp, viewerRole);
    const btn = el('button', {
      type: 'button',
      className: writeOp.destructive ? 'btn btn-danger' : 'btn',
      textContent: writeOp.label,
      disabled: !allowed,
      title: allowed ? null : `Requires role: ${writeOp.role ?? 'operator'}`,
      onClick: async () => {
        if (!allowed) return;
        showError('');
        showNotice('');
        if (isDirect) {
          const idField = writeOp.fields.find((f) => f.name === paramName);
          const coerced = idField ? coerceFieldValue(idField, itemId) : { include: true, value: itemId, error: null };
          if (coerced.error) { showError(coerced.error); return; }
          const values = { [paramName]: coerced.value };
          if (writeOp.destructive) {
            const target = currentItem?.name ?? currentItem?.title ?? describeOperationTarget(writeOp, values);
            const ok = await confirmDestructive({
              title: `Confirm ${writeOp.name}`,
              target: `${target} (${itemId})`,
              description: writeOp.description,
              confirmLabel: writeOp.label,
            });
            if (!ok) return;
          }
          btn.disabled = true;
          try {
            const res = await api.callOperation(writeOp, values);
            if (res?.removed) {
              navigate(`#/group/${encodeURIComponent(group.id)}`);
              return;
            }
            showNotice(`${writeOp.label} succeeded.`);
            await loadDetail();
          } catch (err) {
            showError(err.message ?? String(err));
          } finally {
            btn.disabled = false;
          }
          return;
        }

        // Show form prefilled with item id.
        clearEl(activeFormHost);
        const prefill = { [paramName]: itemId };
        const closeBtn = el('button', {
          type: 'button',
          className: 'btn btn-sm',
          textContent: 'Close',
          onClick: () => { activeFormHost.hidden = true; clearEl(activeFormHost); },
        });
        const card = el('section', { className: 'card' },
          el('div', { className: 'card-header-row' },
            el('h2', { className: 'section-title', textContent: writeOp.label }),
            closeBtn,
          ),
          writeOp.description ? el('p', { className: 'muted small', textContent: writeOp.description }) : null,
          renderOperationForm(writeOp, {
            api,
            prefill,
            onSuccess: async (res) => {
              if (res?.removed) {
                navigate(`#/group/${encodeURIComponent(group.id)}`);
                return;
              }
              showNotice(`${writeOp.label} succeeded.`);
              await loadDetail();
            },
          }),
        );
        activeFormHost.appendChild(card);
        activeFormHost.hidden = false;
        activeFormHost.querySelector('input, textarea, select, button')?.focus();
      },
    });
    actionBar.appendChild(btn);
  }

  // Item-scoped read operations (e.g. team.messages, member.messages, task.messages, run.log).
  const itemReads = group.reads.filter((op) => op !== detailOp && op.idParam === idParam);
  if (itemReads.length) {
    const readCard = el('section', { className: 'card' },
      el('h2', { className: 'section-title', textContent: 'Related queries' }),
    );
    for (const readOp of itemReads) {
      readCard.appendChild(el('details', { className: 'op-card' },
        el('summary', { className: 'op-summary' },
          el('span', { className: 'op-name', textContent: readOp.label }),
          el('span', { className: 'badge badge-neutral', textContent: 'read-only' }),
        ),
        el('div', { className: 'op-body' },
          renderOperationForm(readOp, {
            api,
            prefill: { [idParam]: itemId },
            submitLabel: 'Run',
          }),
        ),
      ));
    }
    root.appendChild(readCard);
  }

  loadDetail();
  return { element: root, cleanup: () => {} };
}
