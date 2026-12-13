/**
 * Purpose-built Users view (owner only): create users (displaying one-time API tokens),
 * update roles, reset tokens, manage external identities (<provider>:<id>), and remove users.
 */
import { canUseOperation, ROLES } from '../auth.js';
import { clearEl, confirmDestructive, el } from '../forms.js';

export function renderUsersView({ model, api, viewer }) {
  const viewerRole = viewer?.role ?? 'read';
  const listOp = model.operationsByMcp.get('user_list');
  const addOp = model.operationsByMcp.get('user_add');
  const updateOp = model.operationsByMcp.get('user_update');
  const removeOp = model.operationsByMcp.get('user_remove');
  const resetOp = model.operationsByMcp.get('user_token_reset');
  const idAddOp = model.operationsByMcp.get('user_identity_add');
  const idRemoveOp = model.operationsByMcp.get('user_identity_remove');

  const canManage = canUseOperation(addOp, viewerRole);
  const root = el('div', { className: 'view-stack' });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });

  root.appendChild(el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Users' }),
      el('p', { className: 'muted small', textContent: 'Manage users, roles (read / operator / owner), API tokens, and external identities.' }),
    ),
    el('div', { className: 'inline-actions' }, refreshBtn),
  ));

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const tokenBox = el('div', { className: 'alert alert-ok token-reveal', role: 'status', hidden: true });
  root.append(errorBox, tokenBox);

  const showError = (msg) => {
    errorBox.textContent = msg ?? '';
    errorBox.hidden = !msg;
  };

  const showOneTimeToken = (userName, role, token) => {
    clearEl(tokenBox);
    tokenBox.append(
      el('p', {}, el('strong', { textContent: `One-time API token for ${userName} (${role})` }), ' — copy it now; it will not be shown again:'),
      el('pre', { className: 'code-block mono', textContent: token }),
    );
    tokenBox.hidden = false;
  };

  // Add user card
  const nameInput = el('input', {
    id: 'user-add-name',
    type: 'text',
    className: 'input',
    placeholder: 'e.g. alice',
    required: true,
    disabled: !canManage,
  });
  const roleSelect = el('select', { id: 'user-add-role', className: 'input', disabled: !canManage },
    ...ROLES.map((r) => el('option', { value: r, textContent: r, selected: r === 'operator' })),
  );
  const createBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary',
    textContent: 'Create user',
    disabled: !canManage,
  });
  const addForm = el('form', { className: 'card op-form' },
    el('h2', { className: 'section-title', textContent: 'Add user' }),
    el('div', { className: 'inline-actions' },
      el('div', { className: 'field' },
        el('label', { for: 'user-add-name', className: 'field-label', textContent: 'Name *' }),
        nameInput,
      ),
      el('div', { className: 'field' },
        el('label', { for: 'user-add-role', className: 'field-label', textContent: 'Role *' }),
        roleSelect,
      ),
      createBtn,
    ),
  );
  addForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!addOp || !canManage) return;
    showError('');
    createBtn.disabled = true;
    try {
      const created = await api.callOperation(addOp, { name: nameInput.value.trim(), role: roleSelect.value });
      nameInput.value = '';
      showOneTimeToken(created.name, created.role, created.token);
      await loadUsers();
    } catch (err) {
      showError(err.message ?? String(err));
    } finally {
      createBtn.disabled = !canManage;
    }
  });
  root.appendChild(addForm);

  const listHost = el('section', { className: 'card view-stack', 'aria-live': 'polite' });
  root.appendChild(listHost);

  const renderUserCard = (u) => {
    const rolePicker = el('select', { className: 'input input-sm', 'aria-label': `Role for ${u.name}`, disabled: !canUseOperation(updateOp, viewerRole) },
      ...ROLES.map((r) => el('option', { value: r, textContent: r, selected: r === u.role })),
    );
    const saveRoleBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm',
      textContent: 'Update role',
      disabled: !canUseOperation(updateOp, viewerRole),
      onClick: async () => {
        showError('');
        saveRoleBtn.disabled = true;
        try {
          await api.callOperation(updateOp, { name: u.name, role: rolePicker.value });
          await loadUsers();
        } catch (err) {
          showError(err.message ?? String(err));
        } finally {
          saveRoleBtn.disabled = !canUseOperation(updateOp, viewerRole);
        }
      },
    });
    const resetTokenBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm',
      textContent: 'Reset token',
      disabled: !canUseOperation(resetOp, viewerRole),
      onClick: async () => {
        const ok = await confirmDestructive({
          title: `Reset token for ${u.name}`,
          target: u.name,
          description: 'The previous API token will stop working immediately.',
          confirmLabel: 'Reset token',
        });
        if (!ok) return;
        showError('');
        try {
          const res = await api.callOperation(resetOp, { name: u.name });
          showOneTimeToken(res.name, res.role, res.token);
        } catch (err) {
          showError(err.message ?? String(err));
        }
      },
    });
    const removeBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-danger',
      textContent: 'Remove',
      disabled: !canUseOperation(removeOp, viewerRole),
      onClick: async () => {
        const ok = await confirmDestructive({
          title: `Remove user ${u.name}`,
          target: u.name,
          description: 'Removes the user, their API token, and all mapped external identities.',
          confirmLabel: 'Remove',
        });
        if (!ok) return;
        showError('');
        try {
          await api.callOperation(removeOp, { name: u.name });
          await loadUsers();
        } catch (err) {
          showError(err.message ?? String(err));
        }
      },
    });

    const identitiesList = el('div', { className: 'inline-actions' });
    if (u.identities?.length) {
      for (const ident of u.identities) {
        identitiesList.appendChild(el('span', { className: 'meta-pill mono' },
          ident,
          ' ',
          el('button', {
            type: 'button',
            className: 'btn btn-xs',
            textContent: '×',
            'aria-label': `Remove identity ${ident}`,
            disabled: !canUseOperation(idRemoveOp, viewerRole),
            onClick: async () => {
              showError('');
              try {
                await api.callOperation(idRemoveOp, { name: u.name, identity: ident });
                await loadUsers();
              } catch (err) {
                showError(err.message ?? String(err));
              }
            },
          }),
        ));
      }
    } else {
      identitiesList.appendChild(el('span', { className: 'muted small', textContent: 'No external identities mapped.' }));
    }

    const idInput = el('input', {
      type: 'text',
      className: 'input input-sm',
      placeholder: 'proxy:alice or chat-main:123',
      'aria-label': `Add identity for ${u.name}`,
      disabled: !canUseOperation(idAddOp, viewerRole),
    });
    const idForm = el('form', { className: 'inline-actions' },
      idInput,
      el('button', { type: 'submit', className: 'btn btn-sm', textContent: 'Add identity', disabled: !canUseOperation(idAddOp, viewerRole) }),
    );
    idForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!idInput.value.trim()) return;
      showError('');
      try {
        await api.callOperation(idAddOp, { name: u.name, identity: idInput.value.trim() });
        idInput.value = '';
        await loadUsers();
      } catch (err) {
        showError(err.message ?? String(err));
      }
    });

    return el('article', { className: 'user-row card' },
      el('div', { className: 'page-header' },
        el('div', { className: 'inline-actions' },
          el('strong', { textContent: u.name }),
          el('span', { className: 'badge badge-neutral', textContent: u.role }),
          el('span', { className: 'muted small', textContent: `Created ${u.created_at}` }),
        ),
        el('div', { className: 'inline-actions' }, rolePicker, saveRoleBtn, resetTokenBtn, removeBtn),
      ),
      identitiesList,
      idForm,
    );
  };

  let disposed = false;
  const loadUsers = async () => {
    if (disposed || !listOp) return;
    clearEl(listHost);
    listHost.appendChild(el('p', { className: 'muted', textContent: 'Loading users…' }));
    try {
      const users = await api.callOperation(listOp, {});
      if (disposed) return;
      clearEl(listHost);
      listHost.appendChild(el('h2', { className: 'section-title', textContent: `Users (${users.length})` }));
      if (!users.length) {
        listHost.appendChild(el('p', { className: 'muted', textContent: 'No users found.' }));
        return;
      }
      for (const u of users) listHost.appendChild(renderUserCard(u));
    } catch (err) {
      if (disposed) return;
      clearEl(listHost);
      showError(err.message ?? String(err));
    }
  };

  refreshBtn.addEventListener('click', loadUsers);
  loadUsers();

  return {
    element: root,
    cleanup: () => { disposed = true; },
  };
}
