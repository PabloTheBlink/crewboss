/**
 * Purpose-built Usage page: queries `usage_summary` with optional date range (`since`, `until`)
 * and `group_by` (tool | model | member | team | persona), showing summary cards and a grouped table.
 */
import { clearEl, el, renderDataTable } from '../forms.js';
import { formatUsageCost, formatUsageCostCard } from '../schema.js';

const GROUP_OPTIONS = [
  ['tool', 'Tool'],
  ['model', 'Model'],
  ['member', 'Member'],
  ['team', 'Team'],
  ['persona', 'Persona'],
];

export function renderUsageView({ model, api }) {
  const usageOp = model.operationsByMcp.get('usage_summary');

  const root = el('div', { className: 'view-stack' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Usage & Cost' }),
      el('p', { className: 'muted small', textContent: 'Token counts and USD spend across runs, grouped by tool, model, member, team, or persona.' }),
    ),
  );

  const sinceInput = el('input', {
    id: 'usage-since',
    type: 'date',
    className: 'input',
    'aria-label': 'Since date',
  });
  const untilInput = el('input', {
    id: 'usage-until',
    type: 'date',
    className: 'input',
    'aria-label': 'Until date',
  });
  const groupSelect = el('select', {
    id: 'usage-group-by',
    className: 'input',
    'aria-label': 'Group by',
  }, ...GROUP_OPTIONS.map(([value, label]) => el('option', { value, textContent: label })));
  const applyBtn = el('button', { type: 'submit', className: 'btn btn-primary btn-sm', textContent: 'Apply' });

  const filterForm = el('form', { className: 'card inline-actions' },
    el('label', { for: 'usage-since', className: 'field-label', textContent: 'Since' }),
    sinceInput,
    el('label', { for: 'usage-until', className: 'field-label', textContent: 'Until' }),
    untilInput,
    el('label', { for: 'usage-group-by', className: 'field-label', textContent: 'Group by' }),
    groupSelect,
    applyBtn,
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const statsGrid = el('div', { className: 'stats-grid', 'aria-live': 'polite' });
  const tableHost = el('div', { 'aria-live': 'polite' });
  const tableCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Breakdown' }),
    tableHost,
  );

  root.append(header, filterForm, errorBox, statsGrid, tableCard);

  let disposed = false;

  const renderStatCard = (label, value, sub = '') => el('div', { className: 'stat-card' },
    el('div', { className: 'stat-label', textContent: label }),
    el('div', { className: 'stat-value', textContent: String(value) }),
    sub ? el('div', { className: 'stat-sub muted small', textContent: sub }) : null,
  );

  const load = async () => {
    if (!usageOp || disposed) return;
    errorBox.hidden = true;
    applyBtn.disabled = true;
    try {
      const payload = { group_by: groupSelect.value };
      if (sinceInput.value) payload.since = sinceInput.value;
      if (untilInput.value) payload.until = untilInput.value;
      const summary = await api.callOperation(usageOp, payload);
      if (disposed) return;

      const t = summary.totals ?? {
        runs: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cost_usd: null, known_cost_runs: 0, unknown_cost_runs: 0,
      };
      const costCard = formatUsageCostCard(t);
      const costSub = costCard.note ? `${t.runs} runs (${costCard.note})` : `${t.runs} runs`;
      clearEl(statsGrid);
      statsGrid.append(
        renderStatCard('Total cost', costCard.value, costSub),
        renderStatCard('Input tokens', t.input_tokens.toLocaleString()),
        renderStatCard('Output tokens', t.output_tokens.toLocaleString()),
        renderStatCard('Cached tokens', t.cached_tokens.toLocaleString()),
      );

      clearEl(tableHost);
      const rows = (summary.groups ?? []).map((g) => ({
        name: g.label,
        runs: g.runs,
        input_tokens: g.input_tokens,
        output_tokens: g.output_tokens,
        cached_tokens: g.cached_tokens,
        cost: formatUsageCost(g),
      }));
      tableHost.appendChild(renderDataTable(rows, { emptyText: 'No runs recorded for this range.' }));
    } catch (err) {
      if (!disposed) {
        errorBox.textContent = err.message ?? String(err);
        errorBox.hidden = false;
      }
    } finally {
      applyBtn.disabled = false;
    }
  };

  filterForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    load();
  });
  groupSelect.addEventListener('change', () => { load(); });

  load();

  return {
    element: root,
    cleanup: () => { disposed = true; },
  };
}
