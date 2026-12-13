/**
 * Purpose-built Run view: run_log (prompt, answer, agent.log tail) plus the run's events,
 * refreshing live while the run is running.
 */
import { clearEl, el, renderDataTable, renderOperationForm } from '../forms.js';

export function renderRunDetailView({ runId, model, api, stream }) {
  const numericId = Number(runId);
  const runShowOp = model.operationsByMcp.get('run_show');
  const runLogOp = model.operationsByMcp.get('run_log');
  const sayOp = model.operationsByMcp.get('say');

  const root = el('div', { className: 'view-stack' });
  const backLink = el('a', { href: '#/group/run', className: 'back-link', textContent: '← Back to Runs' });
  const titleNode = el('h1', { className: 'page-title', textContent: `Run #${runId}` });
  const statusBadge = el('span', { className: 'badge badge-neutral', textContent: 'loading' });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });

  const header = el('div', { className: 'page-header' },
    el('div', { className: 'inline-actions' }, titleNode, statusBadge),
    refreshBtn,
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const metaHost = el('div', { className: 'meta-strip' });
  const eventsHost = el('div', { 'aria-live': 'polite' });
  const answerHost = el('div', { 'aria-live': 'polite' });
  const logHost = el('div', { 'aria-live': 'polite' });
  const promptHost = el('div', { 'aria-live': 'polite' });
  const sayHost = el('section', { className: 'card', hidden: true });

  const eventsCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Run events' }),
    eventsHost,
  );
  const answerCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'answer.md' }),
    answerHost,
  );
  const logCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'agent.log (tail)' }),
    logHost,
  );
  const promptCard = el('section', { className: 'card' },
    el('details', { className: 'op-card' },
      el('summary', { className: 'op-summary' }, el('span', { className: 'op-name', textContent: 'prompt.txt' })),
      el('div', { className: 'op-body' }, promptHost),
    ),
  );

  root.append(backLink, header, errorBox, metaHost, sayHost, eventsCard, answerCard, logCard, promptCard);

  let disposed = false;
  let isRunning = false;
  let pollTimer = null;
  let events = [];

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const renderLogSection = (host, text, truncated, emptyMsg) => {
    clearEl(host);
    if (text === null || text === undefined || text === '') {
      host.appendChild(el('p', { className: 'muted', textContent: emptyMsg }));
      return;
    }
    if (truncated) {
      host.appendChild(el('p', { className: 'muted small', textContent: 'Output truncated to bounded tail.' }));
    }
    host.appendChild(el('pre', { className: 'code-block log-pre', textContent: text }));
  };

  const renderEvents = () => {
    clearEl(eventsHost);
    eventsHost.appendChild(renderDataTable(events, { emptyText: 'No events recorded for this run.' }));
  };

  const renderMeta = (run) => {
    clearEl(metaHost);
    const items = [
      ['Kind', run.kind],
      ['Name', run.name],
      ['Model', run.tool || run.model ? `${run.tool ?? '?'}:${run.model ?? '?'}` : '—'],
      ['Started', run.started_at ?? '—'],
      ['Ended', run.ended_at ?? '—'],
      ['Exit', run.exit_code ?? '—'],
      ['Repo', run.repo ?? '—'],
    ];
    for (const [k, v] of items) {
      metaHost.appendChild(el('span', { className: 'meta-pill' },
        el('strong', { textContent: `${k}: ` }),
        String(v),
      ));
    }
    if (run.summary) {
      metaHost.appendChild(el('p', { className: 'run-summary', textContent: run.summary }));
    }
  };

  const updateSayPanel = () => {
    clearEl(sayHost);
    if (isRunning && sayOp) {
      sayHost.hidden = false;
      sayHost.append(
        el('h2', { className: 'section-title', textContent: 'Reply to running agent' }),
        renderOperationForm(sayOp, {
          api,
          prefill: { run_id: numericId },
          onSuccess: async () => { await loadAll(); },
        }),
      );
    } else {
      sayHost.hidden = true;
    }
  };

  const loadLogOnly = async () => {
    if (!runLogOp || disposed) return;
    try {
      const log = await api.callOperation(runLogOp, { run_id: numericId });
      if (disposed) return;
      renderLogSection(answerHost, log.answer, log.answer_truncated, 'No answer.md yet.');
      renderLogSection(logHost, log.log, log.log_truncated, 'No agent.log output yet.');
      renderLogSection(promptHost, log.prompt, log.prompt_truncated, 'No prompt.txt recorded.');
      if (log.status && log.status !== 'running' && isRunning) {
        isRunning = false;
        stopPolling();
        await loadAll();
      }
    } catch { /* ignore transient log refresh error */ }
  };

  const loadAll = async () => {
    if (disposed || !Number.isSafeInteger(numericId) || numericId < 1) {
      errorBox.textContent = `Invalid run ID: ${runId}`;
      errorBox.hidden = false;
      return;
    }
    errorBox.hidden = true;
    try {
      const [run, log] = await Promise.all([
        runShowOp ? api.callOperation(runShowOp, { run_id: numericId }) : Promise.resolve(null),
        runLogOp ? api.callOperation(runLogOp, { run_id: numericId }) : Promise.resolve(null),
      ]);
      if (disposed) return;

      const status = run?.status ?? log?.status ?? 'unknown';
      titleNode.textContent = `Run #${numericId}${run?.name ? ` · ${run.name}` : ''}`;
      statusBadge.textContent = status;
      statusBadge.className = `badge badge-${status}`;

      if (run) {
        renderMeta(run);
        events = Array.isArray(run.events) ? run.events : [];
        renderEvents();
      }
      if (log) {
        renderLogSection(answerHost, log.answer, log.answer_truncated, 'No answer.md yet.');
        renderLogSection(logHost, log.log, log.log_truncated, 'No agent.log output yet.');
        renderLogSection(promptHost, log.prompt, log.prompt_truncated, 'No prompt.txt recorded.');
      }

      const wasRunning = isRunning;
      isRunning = status === 'running';
      if (isRunning !== wasRunning) updateSayPanel();
      if (isRunning && pollTimer === null) {
        pollTimer = setInterval(() => { loadLogOnly(); }, 3000);
      } else if (!isRunning) {
        stopPolling();
      }
    } catch (err) {
      if (!disposed) {
        errorBox.textContent = err.message ?? String(err);
        errorBox.hidden = false;
      }
    }
  };

  refreshBtn.addEventListener('click', () => { loadAll(); });

  const unsubRun = stream.subscribe('run', (ev) => {
    if (disposed || Number(ev.id) !== numericId) return;
    loadAll();
  });

  const unsubMsg = stream.subscribe('message', (ev) => {
    if (disposed) return;
    if (ev.owner_kind === 'run' && String(ev.owner_id) === String(numericId)) {
      if (!events.some((item) => item.id === ev.id)) {
        events = [...events, ev];
        renderEvents();
      }
      loadLogOnly();
    }
  });

  loadAll();

  return {
    element: root,
    cleanup: () => {
      disposed = true;
      stopPolling();
      unsubRun();
      unsubMsg();
    },
  };
}
