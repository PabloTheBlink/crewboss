/** Purpose-built Mods view with direct add, update, and remove actions. */
import { clearEl, el, renderDataTable, renderOperationForm } from '../forms.js';
import { renderExtraOperationsSection } from './generic.js';

const ACTION_TO_MCP = { add: 'mod_add', update: 'mod_update', remove: 'mod_remove' };

export function createModActionFlow(callOp) {
  async function run(action, rawParams) {
    const mcp = ACTION_TO_MCP[action];
    if (!mcp) throw new Error(`unsupported mod action: ${action}`);
    const params = Object.fromEntries(Object.entries(rawParams ?? {}).filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
      .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
    const result = await callOp(mcp, params);
    return { action, mcp, params, result };
  }
  return {
    add: ({ source, ref } = {}) => run('add', { source, ref }),
    update: ({ name, ref } = {}) => run('update', { name, ref }),
    remove: ({ name } = {}) => run('remove', { name }),
  };
}

export function renderModsView({ group, model, api }) {
  const listOp = model.operationsByMcp.get('mod_list');
  const installOp = model.operationsByMcp.get('mod_install');
  const searchOp = model.operationsByMcp.get('mod_search');

  const flow = createModActionFlow((mcp, params) => {
    const op = model.operationsByMcp.get(mcp);
    if (!op) throw new Error(`operation not available: ${mcp}`);
    return api.callOperation(op, params);
  });

  const root = el('div', { className: 'view-stack' });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Mods' }),
      el('p', { className: 'muted small', textContent: 'Add, update, or remove configured mods.' }),
    ),
    refreshBtn,
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const noticeBox = el('div', { className: 'alert alert-ok', 'aria-live': 'polite', hidden: true });
  const listHost = el('div', { 'aria-live': 'polite' });

  const listCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Configured mods' }),
    listHost,
  );

  // Add mod form.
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
  const addModBtn = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Add mod' });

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
    el('div', { className: 'form-actions' }, addModBtn),
  );

  root.append(header, errorBox, noticeBox, listCard, addCard);

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  };
  const showNotice = (msg) => {
    noticeBox.textContent = msg;
    noticeBox.hidden = !msg;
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
            textContent: 'Update',
            onClick: async () => {
              showError('');
              showNotice('');
              try {
                const state = await flow.update({ name: row.name });
                showNotice(`Updated mod ${row.name}: ${state.result?.status ?? 'done'}.`);
                await loadMods();
              } catch (err) {
                showError(err.message ?? String(err));
              }
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-danger',
            textContent: 'Remove',
            onClick: async () => {
              showError('');
              showNotice('');
              try {
                const state = await flow.remove({ name: row.name });
                showNotice(`Removed mod ${row.name}: ${state.result?.status ?? 'done'}.`);
                await loadMods();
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
    addModBtn.disabled = true;
    try {
      const state = await flow.add({ source: sourceInput.value, ref: refInput.value });
      showNotice(`Added mod: ${state.result?.name ?? sourceInput.value} (${state.result?.status ?? 'done'}).`);
      sourceInput.value = '';
      refInput.value = '';
      await loadMods();
    } catch (err) {
      showError(err.message ?? String(err));
    } finally {
      addModBtn.disabled = false;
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
