/**
 * Purpose-built Config view: JSON editor loaded from config_get, client parse guard,
 * and config_set with exact inline validation error.
 * Pure parse/save guard exports have zero top-level DOM dependencies so node:test can import them.
 */
import { canUseOperation } from '../auth.js';
import { clearEl, el, renderDefinitionList } from '../forms.js';
import { renderExtraOperationsSection } from './generic.js';

/** Pure parse guard: returns `{ ok, value, error }`. Only plain JSON objects are saveable. */
export function parseConfigJson(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, value: null, error: 'Configuration JSON must not be empty.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, value: null, error: `Invalid JSON: ${err.message}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, value: null, error: 'Configuration must be a JSON object.' };
  }
  return { ok: true, value: parsed, error: null };
}

/** Pure helper: returns whether raw editor text is allowed to trigger config_set. */
export function canSaveConfig(rawText) {
  return parseConfigJson(rawText).ok;
}

/**
 * Pure save guard wrapper: refuses to call `saveFn` when JSON is unparseable,
 * otherwise calls `saveFn(parsed)` and propagates/returns structured result.
 */
export async function saveConfigGuarded(rawText, saveFn) {
  const check = parseConfigJson(rawText);
  if (!check.ok) {
    return { saved: false, error: check.error, result: null };
  }
  try {
    const result = await saveFn(check.value);
    return { saved: true, error: null, result };
  } catch (err) {
    return { saved: false, error: err.message ?? String(err), result: null };
  }
}

export function renderConfigView({ group, model, api, viewer = null, onConfigUpdated = null }) {
  const getOp = model.operationsByMcp.get('config_get');
  const setOp = model.operationsByMcp.get('config_set');
  const viewerRole = viewer?.role ?? 'owner';
  const canEdit = canUseOperation(setOp, viewerRole);

  const root = el('div', { className: 'view-stack' });
  const reloadBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Reload' });
  const formatBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Format JSON' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Config' }),
      el('p', { className: 'muted small', textContent: 'Edit crewboss.json. Server validates atomically before writing.' }),
    ),
    el('div', { className: 'inline-actions' }, formatBtn, reloadBtn),
  );

  const editor = el('textarea', {
    id: 'config-json-editor',
    className: 'input textarea mono config-editor',
    rows: 22,
    spellcheck: 'false',
    disabled: !canEdit,
  });
  const parseErrorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const saveOkBox = el('div', { className: 'alert alert-ok', 'aria-live': 'polite', hidden: true });
  const saveBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary',
    textContent: 'Save config',
    disabled: !canEdit,
    title: canEdit ? null : 'Requires role: owner',
  });

  const form = el('form', { className: 'card view-stack', novalidate: true },
    el('div', { className: 'field' },
      el('label', { for: 'config-json-editor', className: 'field-label', textContent: 'crewboss.json *' }),
      editor,
    ),
    parseErrorBox,
    saveOkBox,
    el('div', { className: 'form-actions' }, saveBtn),
  );

  const resolvedHost = el('section', { className: 'card', 'aria-live': 'polite' },
    el('h2', { className: 'section-title', textContent: 'Resolved configuration' }),
  );
  const resolvedBody = el('div');
  resolvedHost.appendChild(resolvedBody);

  root.append(header, form, resolvedHost);

  const updateGuard = () => {
    const check = parseConfigJson(editor.value);
    saveBtn.disabled = !canEdit || !check.ok;
    if (!check.ok) {
      parseErrorBox.textContent = check.error;
      parseErrorBox.hidden = false;
    } else {
      parseErrorBox.hidden = true;
      parseErrorBox.textContent = '';
    }
    return check;
  };

  editor.addEventListener('input', () => {
    saveOkBox.hidden = true;
    updateGuard();
  });

  formatBtn.addEventListener('click', () => {
    const check = updateGuard();
    if (check.ok) {
      editor.value = `${JSON.stringify(check.value, null, 2)}\n`;
    }
  });

  const renderResolved = (resolved) => {
    clearEl(resolvedBody);
    resolvedBody.appendChild(renderDefinitionList(resolved));
  };

  const loadConfig = async () => {
    if (!getOp) return;
    parseErrorBox.hidden = true;
    saveOkBox.hidden = true;
    try {
      const data = await api.callOperation(getOp, {});
      editor.value = `${JSON.stringify(data.raw, null, 2)}\n`;
      renderResolved(data.resolved);
      updateGuard();
    } catch (err) {
      parseErrorBox.textContent = err.message ?? String(err);
      parseErrorBox.hidden = false;
    }
  };

  reloadBtn.addEventListener('click', () => { loadConfig(); });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    saveOkBox.hidden = true;
    if (!setOp || !canEdit) return;
    const prevDisabled = saveBtn.disabled;
    saveBtn.disabled = true;
    const outcome = await saveConfigGuarded(editor.value, (config) => api.callOperation(setOp, { config }));
    if (!outcome.saved) {
      parseErrorBox.textContent = outcome.error;
      parseErrorBox.hidden = false;
      saveBtn.disabled = !canSaveConfig(editor.value) || prevDisabled;
      return;
    }
    parseErrorBox.hidden = true;
    editor.value = `${JSON.stringify(outcome.result.raw, null, 2)}\n`;
    renderResolved(outcome.result.resolved);
    if (onConfigUpdated) onConfigUpdated(outcome.result);
    saveOkBox.textContent = `Saved ${outcome.result.resolved?.path ?? 'crewboss.json'}.`;
    saveOkBox.hidden = false;
    updateGuard();
  });

  // Render any newly added registry operations in the config group automatically.
  const extraOps = (group?.operations ?? []).filter((op) => op.mcp !== 'config_get' && op.mcp !== 'config_set');
  const extraSection = renderExtraOperationsSection({ operations: extraOps, api, viewerRole });
  if (extraSection) root.appendChild(extraSection);

  loadConfig();
  return { element: root, cleanup: () => {} };
}
