/**
 * Shared DOM primitives, schema-driven form generation, confirmation dialog,
 * definition list, and derived-column table rendering.
 * Strictly CSP-safe: no innerHTML with untrusted text, no inline styles, no inline handlers.
 */
import {
  NULL_SENTINEL,
  coerceFormValues,
  deriveColumns,
  deriveRowStatus,
  describeOperationTarget,
  extractItemId,
  formatCellValue,
  humanizeIdentifier,
  statusBadgeVariant,
} from './schema.js';

let idCounter = 0;
function nextId(prefix) {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'textContent') node.textContent = value;
    else if (key === 'hidden') node.hidden = Boolean(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clearEl(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** Accessible confirmation dialog naming the operation and its target. */
export function confirmDestructive({ title, target, description = '', confirmLabel = 'Confirm' }) {
  return new Promise((resolve) => {
    const dialog = el('dialog', { className: 'confirm-dialog', 'aria-labelledby': 'confirm-title' });
    const heading = el('h2', { id: 'confirm-title', className: 'confirm-title', textContent: title });
    const body = el('p', { className: 'confirm-body' },
      'This action is marked destructive. Target: ',
      el('strong', { textContent: String(target) }),
      '.',
    );
    const detail = description ? el('p', { className: 'muted small', textContent: description }) : null;

    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(accepted);
    };

    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn',
      textContent: 'Cancel',
      onClick: () => finish(false),
    });
    const okBtn = el('button', {
      type: 'button',
      className: 'btn btn-danger',
      textContent: confirmLabel,
      onClick: () => finish(true),
    });

    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      finish(false);
    });
    dialog.addEventListener('close', () => finish(false));

    const actions = el('div', { className: 'confirm-actions' }, cancelBtn, okBtn);
    dialog.append(heading, body, ...(detail ? [detail] : []), actions);
    document.body.appendChild(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    cancelBtn.focus();
  });
}

function buildFieldControl(field, initialValue) {
  const inputId = nextId(`field-${field.name}`);
  const descId = field.description ? `${inputId}-desc` : null;
  let input;
  let clearCheckbox = null;

  if (field.control === 'select') {
    input = el('select', {
      id: inputId,
      name: field.name,
      className: 'input',
      required: field.required,
      'aria-describedby': descId,
    });
    if (!field.required) {
      input.appendChild(el('option', { value: '', textContent: '— Select —' }));
    }
    for (const opt of field.options ?? []) {
      const optionEl = el('option', { value: String(opt), textContent: String(opt) });
      if (initialValue !== undefined && initialValue !== null && String(initialValue) === String(opt)) {
        optionEl.selected = true;
      }
      input.appendChild(optionEl);
    }
    if (field.nullable) {
      const clearOpt = el('option', { value: NULL_SENTINEL, textContent: '(Clear / null)' });
      if (initialValue === null) clearOpt.selected = true;
      input.appendChild(clearOpt);
    }
  } else if (field.control === 'checkbox') {
    input = el('input', {
      id: inputId,
      name: field.name,
      type: 'checkbox',
      className: 'checkbox',
      'aria-describedby': descId,
    });
    if (initialValue === true) {
      input.checked = true;
      input.dataset.touched = '1';
    } else if (initialValue === false) {
      input.checked = false;
      input.dataset.touched = '1';
    }
    input.addEventListener('change', () => {
      input.dataset.touched = '1';
    });
  } else if (field.control === 'textarea' || field.control === 'lines' || field.control === 'json') {
    const isCode = field.control === 'json' || field.control === 'lines';
    const placeholder = field.control === 'lines'
      ? 'One item per line'
      : field.control === 'json'
        ? '{}'
        : '';
    input = el('textarea', {
      id: inputId,
      name: field.name,
      className: isCode ? 'input textarea mono' : 'input textarea',
      rows: field.control === 'json' ? 6 : 4,
      required: field.required,
      placeholder,
      'aria-describedby': descId,
    });
    if (initialValue !== undefined && initialValue !== null) {
      if (field.control === 'lines' && Array.isArray(initialValue)) {
        input.value = initialValue.join('\n');
      } else if (field.control === 'json' && typeof initialValue === 'object') {
        input.value = JSON.stringify(initialValue, null, 2);
      } else {
        input.value = String(initialValue);
      }
    }
  } else {
    input = el('input', {
      id: inputId,
      name: field.name,
      type: field.control === 'number' ? 'number' : 'text',
      className: 'input',
      required: field.required,
      step: field.step ?? undefined,
      'aria-describedby': descId,
    });
    if (initialValue !== undefined && initialValue !== null) {
      input.value = String(initialValue);
    }
  }

  const labelContent = [
    field.label,
    field.required ? el('span', { className: 'req-mark', 'aria-hidden': 'true', textContent: ' *' }) : null,
  ];
  const label = el('label', { for: inputId, className: 'field-label' }, ...labelContent);

  if (field.nullable && field.control !== 'select' && field.control !== 'checkbox') {
    const clearId = `${inputId}-clear`;
    clearCheckbox = el('input', { id: clearId, type: 'checkbox', className: 'checkbox' });
    clearCheckbox.addEventListener('change', () => {
      input.disabled = clearCheckbox.checked;
    });
    const clearWrap = el('label', { for: clearId, className: 'clear-toggle' }, clearCheckbox, 'Clear (null)');
    const header = el('div', { className: 'field-header' }, label, clearWrap);
    const desc = field.description ? el('div', { id: descId, className: 'field-help', textContent: field.description }) : null;
    const errNode = el('div', { className: 'field-error', hidden: true });
    return {
      wrapper: el('div', { className: 'field' }, header, input, desc, errNode),
      readRaw: () => (clearCheckbox.checked ? null : input.value),
      setError: (msg) => {
        errNode.textContent = msg ?? '';
        errNode.hidden = !msg;
      },
      input,
    };
  }

  const desc = field.description ? el('div', { id: descId, className: 'field-help', textContent: field.description }) : null;
  const errNode = el('div', { className: 'field-error', hidden: true });

  if (field.control === 'checkbox') {
    const checkRow = el('div', { className: 'checkbox-row' }, input, label);
    return {
      wrapper: el('div', { className: 'field field-checkbox' }, checkRow, desc, errNode),
      readRaw: () => {
        if (input.checked) return true;
        if (field.required || input.dataset.touched === '1') return false;
        return undefined;
      },
      setError: (msg) => {
        errNode.textContent = msg ?? '';
        errNode.hidden = !msg;
      },
      input,
    };
  }

  return {
    wrapper: el('div', { className: 'field' }, label, input, desc, errNode),
    readRaw: () => input.value,
    setError: (msg) => {
      errNode.textContent = msg ?? '';
      errNode.hidden = !msg;
    },
    input,
  };
}

/**
 * Render an interactive form generated directly from an OperationModel's inputSchema.
 * Handles client-side coercion, destructive confirmation dialog, inline server errors,
 * and aria-live result reporting.
 */
export function renderOperationForm(op, {
  api,
  prefill = {},
  submitLabel = null,
  compact = false,
  skipConfirm = false,
  disabled = false,
  disabledReason = null,
  onSuccess = null,
  showResult = true,
} = {}) {
  const form = el('form', {
    className: compact ? 'op-form op-form-compact' : 'op-form',
    novalidate: true,
  });

  const controls = new Map();
  const fieldContainer = el('div', { className: compact ? 'field-grid-compact' : 'field-grid' });
  for (const field of op.fields) {
    const built = buildFieldControl(field, prefill[field.name]);
    if (disabled && built.input) built.input.disabled = true;
    controls.set(field.name, built);
    fieldContainer.appendChild(built.wrapper);
  }
  if (op.fields.length) form.appendChild(fieldContainer);

  const btnText = submitLabel ?? (op.readOnly ? 'Run' : op.label);
  const btnClass = op.destructive ? 'btn btn-danger' : op.readOnly ? 'btn' : 'btn btn-primary';
  const submitBtn = el('button', {
    type: 'submit',
    className: btnClass,
    textContent: btnText,
    disabled,
    title: disabled ? (disabledReason ?? `Requires role: ${op.role ?? 'operator'}`) : null,
  });

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const resultBox = el('div', { className: 'op-result', 'aria-live': 'polite', hidden: true });

  const roleHint = disabled
    ? el('span', { className: 'muted small', textContent: disabledReason ?? `Requires role: ${op.role ?? 'operator'}` })
    : null;
  const actionRow = el('div', { className: 'form-actions' }, submitBtn, roleHint);
  form.append(actionRow, errorBox, resultBox);

  form.addEventListener('submit', async (ev) => {
    if (disabled) { ev.preventDefault(); return; }
    ev.preventDefault();
    errorBox.hidden = true;
    errorBox.textContent = '';

    const rawValues = {};
    for (const [name, ctrl] of controls) {
      ctrl.setError(null);
      rawValues[name] = ctrl.readRaw();
    }

    const { values, errors } = coerceFormValues(op.fields, rawValues);
    const errorEntries = Object.entries(errors);
    if (errorEntries.length) {
      for (const [name, msg] of errorEntries) {
        controls.get(name)?.setError(msg);
      }
      errorBox.textContent = errorEntries.map(([, msg]) => msg).join('; ');
      errorBox.hidden = false;
      return;
    }

    if (!skipConfirm && !op.readOnly && op.destructive) {
      const target = describeOperationTarget(op, values);
      const ok = await confirmDestructive({
        title: `Confirm ${op.name}`,
        target,
        description: op.description,
        confirmLabel: btnText,
      });
      if (!ok) return;
    }

    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.textContent = 'Running…';
    try {
      const result = await api.callOperation(op, values);
      if (showResult) {
        clearEl(resultBox);
        resultBox.appendChild(renderJsonResult(result));
        resultBox.hidden = false;
      }
      if (onSuccess) await onSuccess(result, values);
    } catch (err) {
      errorBox.textContent = err.message ?? String(err);
      errorBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  });

  return form;
}

/** Render any JSON response cleanly (table for array of objects, dl for object, pre fallback). */
export function renderJsonResult(data, { onRowClick = null, detailOp = null } = {}) {
  if (data === null || data === undefined) {
    return el('p', { className: 'muted', textContent: 'No result.' });
  }
  if (Array.isArray(data)) {
    if (!data.length) return el('p', { className: 'muted', textContent: 'Empty list (0 items).' });
    if (typeof data[0] === 'object' && data[0] !== null) {
      return renderDataTable(data, { onRowClick, detailOp });
    }
    return el('ul', { className: 'plain-list' }, ...data.map((item) => el('li', { textContent: String(item) })));
  }
  if (typeof data === 'object') {
    return renderDefinitionList(data);
  }
  return el('pre', { className: 'code-block', textContent: String(data) });
}

/** Render a compact responsive table whose columns are derived from the returned objects. */
export function renderDataTable(rows, {
  columns = null,
  detailOp = null,
  onRowClick = null,
  rowHref = null,
  extraActions = null,
  emptyText = 'No items found.',
} = {}) {
  if (!Array.isArray(rows) || !rows.length) {
    return el('p', { className: 'muted empty-state', textContent: emptyText });
  }

  const cols = columns ?? deriveColumns(rows);
  const hasActions = Boolean(extraActions);
  const table = el('table', { className: 'data-table' });
  const thead = el('thead', {},
    el('tr', {},
      ...cols.map((col) => el('th', { scope: 'col', textContent: col.label })),
      ...(hasActions ? [el('th', { scope: 'col', textContent: 'Actions' })] : []),
    ),
  );

  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    const itemId = extractItemId(row, detailOp);
    const href = rowHref ? rowHref(row, itemId) : null;

    cols.forEach((col, index) => {
      const cellRaw = col.key === 'status' ? deriveRowStatus(row) : row[col.key];
      const formatted = formatCellValue(cellRaw);
      const td = el('td', { title: formatted.truncated ? formatted.full : undefined });
      if (index === 0 && href) {
        td.appendChild(el('a', { href, className: 'row-link', textContent: formatted.text }));
      } else if (index === 0 && onRowClick && itemId !== null) {
        td.appendChild(el('button', {
          type: 'button',
          className: 'link-btn',
          textContent: formatted.text,
          onClick: () => onRowClick(row, itemId),
        }));
      } else if (col.key === 'status') {
        td.appendChild(el('span', { className: `badge badge-${statusBadgeVariant(cellRaw)}`, textContent: formatted.text }));
      } else {
        td.textContent = formatted.text;
      }
      tr.appendChild(td);
    });

    if (hasActions) {
      const td = el('td', { className: 'actions-cell' });
      const nodes = extraActions(row, itemId);
      if (Array.isArray(nodes)) td.append(...nodes);
      else if (nodes) td.appendChild(nodes);
      tr.appendChild(td);
    }

    tbody.appendChild(tr);
  }

  table.append(thead, tbody);
  return el('div', { className: 'table-wrap' }, table);
}

/** Render an object as a semantic <dl> definition list, handling nested values gracefully. */
export function renderDefinitionList(obj, { linkNestedRun = null } = {}) {
  const dl = el('dl', { className: 'detail-dl' });
  for (const [key, value] of Object.entries(obj ?? {})) {
    const dt = el('dt', { textContent: humanizeIdentifier(key) });
    const dd = el('dd');

    if (value === null || value === undefined || value === '') {
      dd.appendChild(el('span', { className: 'muted', textContent: '—' }));
    } else if (typeof value === 'boolean') {
      dd.textContent = value ? 'yes' : 'no';
    } else if (typeof value === 'string' && value.includes('\n')) {
      dd.appendChild(el('pre', { className: 'code-block compact-pre', textContent: value }));
    } else if (Array.isArray(value)) {
      if (!value.length) {
        dd.appendChild(el('span', { className: 'muted', textContent: 'none' }));
      } else if (typeof value[0] === 'object' && value[0] !== null) {
        const rowHref = key === 'runs' && linkNestedRun
          ? (row) => (row.id !== undefined ? linkNestedRun(row.id) : null)
          : null;
        dd.appendChild(renderDataTable(value, { rowHref }));
      } else {
        dd.textContent = value.join(', ');
      }
    } else if (typeof value === 'object') {
      dd.appendChild(el('pre', { className: 'code-block compact-pre', textContent: JSON.stringify(value, null, 2) }));
    } else if (key === 'status') {
      dd.appendChild(el('span', { className: `badge badge-${String(value)}`, textContent: String(value) }));
    } else {
      dd.textContent = String(value);
    }

    dl.append(dt, dd);
  }
  return dl;
}
