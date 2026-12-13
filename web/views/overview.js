/**
 * Purpose-built Overview view: status, doctor checks with fix hints, and running rounds,
 * updated live via SSE run and delivery events.
 */
import { clearEl, el, renderDataTable } from '../forms.js';
import { formatUsageCostCard } from '../schema.js';

function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

export function renderOverviewView({ model, api, stream }) {
  const statusOp = model.operationsByMcp.get('status');
  const doctorOp = model.operationsByMcp.get('doctor');

  const root = el('div', { className: 'view-stack' });
  const refreshBtn = el('button', { type: 'button', className: 'btn', textContent: 'Run refresh' });
  const header = el('div', { className: 'page-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Overview' }),
      el('p', { className: 'muted small', textContent: 'Live server health, running rounds, and workspace diagnostics.' }),
    ),
    refreshBtn,
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const statsGrid = el('div', { className: 'stats-grid', 'aria-live': 'polite' });
  const roundsHost = el('div', { 'aria-live': 'polite' });
  const servicesHost = el('div', { 'aria-live': 'polite' });
  const doctorHost = el('div', { 'aria-live': 'polite' });

  const roundsCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Running rounds' }),
    roundsHost,
  );
  const servicesCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Services, channels & deliveries' }),
    servicesHost,
  );
  const doctorRefreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Run doctor' });
  const doctorCard = el('section', { className: 'card' },
    el('div', { className: 'card-header-row' },
      el('h2', { className: 'section-title', textContent: 'Doctor' }),
      doctorRefreshBtn,
    ),
    doctorHost,
  );

  root.append(header, errorBox, statsGrid, roundsCard, servicesCard, doctorCard);

  let disposed = false;
  let runningRounds = [];

  const renderStatCard = (label, value, sub = '') => el('div', { className: 'stat-card' },
    el('div', { className: 'stat-label', textContent: label }),
    el('div', { className: 'stat-value', textContent: String(value) }),
    sub ? el('div', { className: 'stat-sub muted small', textContent: sub }) : null,
  );

  const renderRounds = () => {
    clearEl(roundsHost);
    roundsHost.appendChild(renderDataTable(runningRounds, {
      emptyText: 'No rounds currently running.',
      rowHref: (row) => (row.id !== undefined ? `#/run/${encodeURIComponent(String(row.id))}` : null),
    }));
  };

  const renderStatus = (data) => {
    clearEl(statsGrid);
    const serveInfo = data.serve
      ? `PID ${data.serve.pid ?? '?'} · last pass ${data.serve.last_pass_duration_ms ?? 0}ms`
      : 'No status snapshot';
    const u = data.usage_today ?? null;
    const usageCard = u ? formatUsageCostCard(u) : null;
    const usageSub = u
      ? [`${u.runs} runs`, `${u.input_tokens} in / ${u.output_tokens} out`, usageCard.note].filter(Boolean).join(' · ')
      : '';
    statsGrid.append(
      renderStatCard('Serve uptime', data.serve ? formatDuration(data.serve.uptime_ms) : '—', serveInfo),
      renderStatCard('Running rounds', (data.running_rounds ?? []).length),
      renderStatCard('Tasks', data.tasks ?? 0, `${data.recurringTasks ?? 0} recurring`),
      renderStatCard('Error backoff', (data.error_backoff ?? []).length, `outbox: ${data.sync_outbox?.pending ?? 0}`),
      ...(u ? [renderStatCard('Usage today', usageCard.value, usageSub)] : []),
    );

    runningRounds = [...(data.running_rounds ?? [])];
    renderRounds();

    clearEl(servicesHost);
    const services = data.services ?? [];
    const deliveries = data.deliveries ?? [];
    if (!services.length && !deliveries.length) {
      servicesHost.appendChild(el('p', { className: 'muted empty-state', textContent: 'No supervised services or channel deliveries.' }));
    } else {
      if (services.length) {
        servicesHost.appendChild(el('h3', { className: 'subsection-title', textContent: 'Supervised services & channels' }));
        servicesHost.appendChild(renderDataTable(services));
      }
      if (deliveries.length) {
        servicesHost.appendChild(el('h3', { className: 'subsection-title', textContent: 'Channel deliveries' }));
        servicesHost.appendChild(renderDataTable(deliveries));
      }
    }
  };

  const renderDoctor = (report) => {
    clearEl(doctorHost);
    const checks = report?.checks ?? [];
    if (!checks.length) {
      doctorHost.appendChild(el('p', { className: 'muted', textContent: 'No checks returned.' }));
      return;
    }
    const list = el('ul', { className: 'doctor-list' });
    for (const c of checks) {
      list.appendChild(el('li', { className: c.ok ? 'doctor-item doctor-ok' : 'doctor-item doctor-fail' },
        el('div', { className: 'doctor-row' },
          el('span', { className: c.ok ? 'badge badge-ok' : 'badge badge-danger', textContent: c.ok ? 'OK' : 'FAIL' }),
          el('strong', { className: 'doctor-check', textContent: c.check }),
          el('span', { className: 'doctor-detail', textContent: c.detail }),
        ),
        c.fix ? el('div', { className: 'doctor-fix' }, el('strong', { textContent: 'Fix: ' }), c.fix) : null,
      ));
    }
    doctorHost.appendChild(list);
  };

  const loadStatus = async () => {
    if (!statusOp || disposed) return;
    try {
      const data = await api.callOperation(statusOp, {});
      if (disposed) return;
      errorBox.hidden = true;
      renderStatus(data);
    } catch (err) {
      if (disposed) return;
      errorBox.textContent = err.message ?? String(err);
      errorBox.hidden = false;
    }
  };

  const loadDoctor = async () => {
    if (!doctorOp || disposed) return;
    doctorRefreshBtn.disabled = true;
    try {
      const report = await api.callOperation(doctorOp, {});
      if (!disposed) renderDoctor(report);
    } catch (err) {
      if (!disposed) {
        clearEl(doctorHost);
        doctorHost.appendChild(el('div', { className: 'alert alert-error', role: 'alert', textContent: err.message ?? String(err) }));
      }
    } finally {
      doctorRefreshBtn.disabled = false;
    }
  };

  refreshBtn.addEventListener('click', () => {
    loadStatus();
    loadDoctor();
  });
  doctorRefreshBtn.addEventListener('click', () => { loadDoctor(); });

  const unsubRun = stream.subscribe('run', (ev) => {
    if (disposed) return;
    if (ev.phase === 'started') {
      const exists = runningRounds.some((r) => r.id === ev.id);
      if (!exists) {
        runningRounds = [
          { id: ev.id, kind: ev.kind, name: ev.name, status: ev.status, started_at: ev.started_at },
          ...runningRounds,
        ];
        renderRounds();
      }
    } else if (ev.phase === 'finished') {
      runningRounds = runningRounds.filter((r) => r.id !== ev.id);
      renderRounds();
    }
    loadStatus();
  });

  const unsubDelivery = stream.subscribe('delivery', () => {
    if (!disposed) loadStatus();
  });

  loadStatus();
  loadDoctor();

  return {
    element: root,
    cleanup: () => {
      disposed = true;
      unsubRun();
      unsubDelivery();
    },
  };
}
