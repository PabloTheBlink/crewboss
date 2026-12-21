/** User tokens and external identity management view. */
import { clearEl, el } from '../forms.js';

export function renderUsersView({ model, api }) {
  const listOp = model.operationsByMcp.get('user_list');
  const addOp = model.operationsByMcp.get('user_add');
  const removeOp = model.operationsByMcp.get('user_remove');
  const resetOp = model.operationsByMcp.get('user_token_reset');
  const identityAddOp = model.operationsByMcp.get('user_identity_add');
  const identityRemoveOp = model.operationsByMcp.get('user_identity_remove');
  const root = el('div', { className: 'view-stack' });
  const error = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const tokenBox = el('div', { className: 'alert alert-ok token-reveal', role: 'status', hidden: true });
  const list = el('div', { className: 'view-stack' });
  const name = el('input', { className: 'input', placeholder: 'User name', maxlength: '80' });
  const identityName = el('input', { className: 'input', placeholder: 'User name', maxlength: '80' });
  const identity = el('input', { className: 'input', placeholder: 'provider:identity' });
  let disposed = false;
  const showError = (message) => { error.textContent = message ?? ''; error.hidden = !message; };
  const showToken = (user, token) => {
    clearEl(tokenBox);
    tokenBox.append(el('p', {}, el('strong', { textContent: `One-time API token for ${user}` }), ' — save it now:'),
      el('pre', { className: 'code-block mono', textContent: token }));
    tokenBox.hidden = false;
  };
  const header = el('div', { className: 'page-header' },
    el('div', {}, el('h1', { className: 'page-title', textContent: 'Users' }),
      el('p', { className: 'muted small', textContent: 'Manage API tokens and linked channel identities.' })));
  const addBtn = el('button', { type: 'button', className: 'btn btn-primary', textContent: 'Create user' });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });
  const identityBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Link identity' });
  root.append(header, error, tokenBox,
    el('section', { className: 'card form-grid' }, el('h2', { className: 'section-title', textContent: 'Create user' }), name, addBtn),
    el('section', { className: 'card form-grid' }, el('h2', { className: 'section-title', textContent: 'Link channel identity' }), identityName, identity, identityBtn),
    el('section', { className: 'card' }, el('div', { className: 'page-header' }, el('h2', { className: 'section-title', textContent: 'Users' }), refreshBtn), list));

  async function load() {
    try {
      const users = await api.callOperation(listOp, {});
      if (disposed) return;
      clearEl(list);
      if (!users.length) list.appendChild(el('p', { className: 'muted', textContent: 'No users found.' }));
      for (const user of users) {
        const row = el('div', { className: 'user-row' }, el('strong', { textContent: user.name }),
          el('span', { className: 'muted small', textContent: user.identities?.join(', ') || 'No linked identities' }));
        const reset = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reset token' });
        const remove = el('button', { type: 'button', className: 'btn btn-sm btn-danger', textContent: 'Remove user' });
        reset.addEventListener('click', async () => {
          try { const result = await api.callOperation(resetOp, { name: user.name }); showToken(result.name, result.token); }
          catch (err) { showError(err.message ?? String(err)); }
        });
        remove.addEventListener('click', async () => {
          try { await api.callOperation(removeOp, { name: user.name }); await load(); }
          catch (err) { showError(err.message ?? String(err)); }
        });
        row.append(el('div', { className: 'inline-actions' }, reset, remove));
        list.appendChild(row);
      }
    } catch (err) { if (!disposed) showError(err.message ?? String(err)); }
  }
  addBtn.addEventListener('click', async () => {
    try { const created = await api.callOperation(addOp, { name: name.value.trim() }); showToken(created.name, created.token); name.value = ''; await load(); }
    catch (err) { showError(err.message ?? String(err)); }
  });
  identityBtn.addEventListener('click', async () => {
    try { await api.callOperation(identityAddOp, { name: identityName.value.trim(), identity: identity.value.trim() }); identity.value = ''; await load(); }
    catch (err) { showError(err.message ?? String(err)); }
  });
  refreshBtn.addEventListener('click', load);
  load();
  return { element: root, cleanup: () => { disposed = true; } };
}
