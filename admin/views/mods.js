/**
 * Purpose-built Mods view: list configured mods, and handle add/update/remove with a
 * two-step plan preview followed by an explicit Apply (confirm: true).
 * Pure plan/apply flow controller has zero top-level DOM dependencies so node:test can import it.
 */
import { clearEl, el, renderDataTable, renderDefinitionList, renderOperationForm } from '../forms.js';
import { renderExtraOperationsSection } from './generic.js';

const ACTION_TO_MCP = {
  add: 'mod_add',
  update: 'mod_update',
  remove: 'mod_remove',
};

/**
 * Pure two-step plan/apply flow controller for mod_add, mod_update, and mod_remove.
 * `callOp(mcpName, params)` executes the underlying registry operation.
 */
export function createModPlanFlow(callOp) {
  let pending = null;

  async function plan(action, rawParams) {
    const mcp = ACTION_TO_MCP[action];
    if (!mcp) throw new Error(`unsupported mod action: ${action}`);
    const params = {};
    for (const [k, v] of Object.entries(rawParams ?? {})) {
      if (k === 'confirm') continue;
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        params[k] = typeof v === 'string' ? v.trim() : v;
      }
    }
    const result = await callOp(mcp, { ...params, confirm: false });
    if (result?.status === 'plan') {
      pending = { phase: 'plan', action, mcp, params, result };
      return pending;
    }
    pending = null;
    return { phase: result?.status ?? 'done', action, mcp, params, result };
  }

  async function apply() {
    if (!pending || pending.phase !== 'plan') {
      throw new Error('no pending mod plan to apply');
    }
    const current = pending;
    const result = await callOp(current.mcp, { ...current.params, confirm: true });
    pending = null;
    return { phase: 'applied', action: current.action, mcp: current.mcp, params: current.params, result };
  }

  function cancel() {
    pending = null;
    return { phase: 'idle' };
  }

  return {
    planAdd: ({ source, ref } = {}) => plan('add', { source, ref }),
    planUpdate: ({ name, ref } = {}) => plan('update', { name, ref }),
    planRemove: ({ name } = {}) => plan('remove', { name }),
    apply,
    cancel,
    getPending: () => pending,
  };
}

export function renderModsView({ group, model, api }) {
  const listOp = model.operationsByMcp.get('mod_list');
  const installOp = model.operationsByMcp.get('mod_install');
  const searchOp = model.operationsByMcp.get('mod_search');

  const flow = createModPlanFlow((mcp, params) => {
    const op = model.operationsByMcp.get(mcp);
    if (!op) throw new Error(`operation not available: ${mcp}`);
    return api.callOperation(op, params);
  });

  const root = el('div', { className: 'view-stack' });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Mods' }),
      el('p', { className: 'muted small', textContent: 'Inspect changes before applying add, update, or remove.' }),
    ),
    refreshBtn,
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const noticeBox = el('div', { className: 'alert alert-ok', 'aria-live': 'polite', hidden: true });
  const planCard = el('section', { className: 'card plan-card', 'aria-live': 'polite', hidden: true });
  const listHost = el('div', { 'aria-live': 'polite' });

  const listCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Configured mods' }),
    listHost,
  );

  // Add mod plan form.
  const sourceInput = el('input', {
    id: 'mod-add-source',
    type: 'text',
    className: 'input',
    required: true,
    placeholder: 'github:owner/repo, HTTPS/SSH URL, or local directory',
  });
  const refInput = el('input', {
    id: 'mod-add-ref',
    type: 'text',
    className: 'input',
    placeholder: 'Optional git ref or commit',
  });
  const planAddBtn = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Plan add' });

  const addCard = el('form', { className: 'card view-stack', novalidate: true },
    el('h2', { className: 'section-title', textContent: 'Add a mod' }),
    el('div', { className: 'field-grid-compact' },
      el('div', { className: 'field' },
        el('label', { for: 'mod-add-source', className: 'field-label', textContent: 'Source *' }),
        sourceInput,
      ),
      el('div', { className: 'field' },
        el('label', { for: 'mod-add-ref', className: 'field-label', textContent: 'Ref (optional)' }),
        refInput,
      ),
    ),
    el('div', { className: 'form-actions' }, planAddBtn),
  );

  root.append(header, errorBox, noticeBox, planCard, listCard, addCard);

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  };
  const showNotice = (msg) => {
    noticeBox.textContent = msg;
    noticeBox.hidden = !msg;
  };

  const renderPlan = (state) => {
    clearEl(planCard);
    if (!state || state.phase !== 'plan') {
      planCard.hidden = true;
      return;
    }
    const review = state.result?.review ?? state.result;
    const applyBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: `Apply ${state.action}`,
      onClick: async () => {
        showError('');
        showNotice('');
        applyBtn.disabled = true;
        try {
          const applied = await flow.apply();
          planCard.hidden = true;
          clearEl(planCard);
          showNotice(`Applied mod ${applied.action}: ${applied.result?.name ?? state.params.name ?? state.params.source} (${applied.result?.status ?? 'done'}).`);
          await loadMods();
        } catch (err) {
          showError(err.message ?? String(err));
          applyBtn.disabled = false;
        }
      },
    });
    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn',
      textContent: 'Cancel',
      onClick: () => {
        flow.cancel();
        planCard.hidden = true;
        clearEl(planCard);
      },
    });

    planCard.append(
      el('div', { className: 'card-header-row' },
        el('h2', { className: 'section-title', textContent: `Plan: mod ${state.action}` }),
        el('span', { className: 'badge badge-warn', textContent: 'Not applied yet' }),
      ),
      renderDefinitionList(review),
      el('div', { className: 'form-actions' }, applyBtn, cancelBtn),
    );
    planCard.hidden = false;
    applyBtn.focus();
  };

  const loadMods = async () => {
    if (!listOp) return;
    showError('');
    clearEl(listHost);
    listHost.appendChild(el('p', { className: 'muted', textContent: 'Loading…' }));
    try {
      const rows = await api.callOperation(listOp, {});
      clearEl(listHost);
      listHost.appendChild(renderDataTable(rows, {
        emptyText: 'No mods configured.',
        extraActions: (row) => [
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            textContent: 'Plan update',
            onClick: async () => {
              showError('');
              showNotice('');
              try {
                const state = await flow.planUpdate({ name: row.name });
                if (state.phase === 'current') {
                  showNotice(`${row.name} is already at ${state.result.commit}.`);
                  renderPlan(null);
                } else {
                  renderPlan(state);
                }
              } catch (err) {
                showError(err.message ?? String(err));
              }
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-danger',
            textContent: 'Plan remove',
            onClick: async () => {
              showError('');
              showNotice('');
              try {
                const state = await flow.planRemove({ name: row.name });
                renderPlan(state);
              } catch (err) {
                showError(err.message ?? String(err));
              }
            },
          }),
        ],
      }));
    } catch (err) {
      clearEl(listHost);
      showError(err.message ?? String(err));
    }
  };

  addCard.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showError('');
    showNotice('');
    planAddBtn.disabled = true;
    try {
      const state = await flow.planAdd({ source: sourceInput.value, ref: refInput.value });
      renderPlan(state);
    } catch (err) {
      showError(err.message ?? String(err));
    } finally {
      planAddBtn.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', () => { loadMods(); });

  // Install & Search sections built on shared generated forms.
  if (installOp) {
    root.appendChild(el('section', { className: 'card' },
      el('h2', { className: 'section-title', textContent: 'Install missing mods' }),
      el('p', { className: 'muted small', textContent: installOp.description }),
      renderOperationForm(installOp, { api, onSuccess: () => loadMods() }),
    ));
  }
  if (searchOp) {
    root.appendChild(el('section', { className: 'card' },
      el('h2', { className: 'section-title', textContent: 'Search GitHub mods' }),
      el('p', { className: 'muted small', textContent: searchOp.description }),
      renderOperationForm(searchOp, { api, compact: true, submitLabel: 'Run' }),
    ));
  }

  // Render any future unknown operations added to the mod group automatically.
  const handled = new Set(['mod_list', 'mod_add', 'mod_update', 'mod_remove', 'mod_install', 'mod_search']);
  const extraOps = (group?.operations ?? []).filter((op) => !handled.has(op.mcp));
  const extraSection = renderExtraOperationsSection({ operations: extraOps, api, onDone: loadMods });
  if (extraSection) root.appendChild(extraSection);

  loadMods();
  return { element: root, cleanup: () => {} };
}
