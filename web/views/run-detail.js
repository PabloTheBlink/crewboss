/**
 * Purpose-built Run view: live-tailed run_log via SSE `run_output` + byte-offset `since`
 * (no polling), Stop button (`run_stop`), Steer input (`run_steer`), Reply/Continue (`say`),
 * token usage and cost metadata, and run events.
 */
import { canUseOperation } from '../auth.js';
import { clearEl, el, renderDataTable, renderOperationForm } from '../forms.js';
import { formatUsageCost } from '../schema.js';
import { createApprovalBanner } from './approvals.js';

function formatCost(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `$${value.toFixed(4)}`;
}

function formatTokens(run) {
  const parts = [];
  if (run.input_tokens != null) parts.push(`${run.input_tokens} in`);
  if (run.output_tokens != null) parts.push(`${run.output_tokens} out`);
  if (run.cached_tokens != null && run.cached_tokens > 0) parts.push(`${run.cached_tokens} cached`);
  return parts.length ? parts.join(' / ') : '—';
}

export function renderRunDetailView({ runId, model, api, stream, viewer = null }) {
  const numericId = Number(runId);
  const viewerRole = viewer?.role ?? 'owner';
  const runShowOp = model.operationsByMcp.get('run_show');
  const runLogOp = model.operationsByMcp.get('run_log');
  const runStopOp = model.operationsByMcp.get('run_stop');
  const runSteerOp = model.operationsByMcp.get('run_steer');
  const sayOp = model.operationsByMcp.get('say');

  const root = el('div', { className: 'view-stack' });
  const backLink = el('a', { href: '#/group/run', className: 'back-link', textContent: '← Back to Runs' });
  const titleNode = el('h1', { className: 'page-title', textContent: `Run #${runId}` });
  const statusBadge = el('span', { className: 'badge badge-neutral', textContent: 'loading' });
  const canStop = canUseOperation(runStopOp, viewerRole);
  const stopBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger btn-sm',
    textContent: 'Stop',
    hidden: true,
    disabled: !canStop,
    title: canStop ? null : 'Requires role: operator',
  });
  const refreshBtn = el('button', { type: 'button', className: 'btn btn-sm', textContent: 'Refresh' });

  const header = el('div', { className: 'page-header' },
    el('div', { className: 'inline-actions' }, titleNode, statusBadge),
    el('div', { className: 'inline-actions' }, stopBtn, refreshBtn),
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const noticeBox = el('div', { className: 'alert alert-ok', role: 'status', hidden: true });
  const metaHost = el('div', { className: 'meta-strip' });
  const steerHost = el('section', { className: 'card', hidden: true });
  const sayHost = el('section', { className: 'card', hidden: true });
  const eventsHost = el('div', { 'aria-live': 'polite' });
  const answerHost = el('div', { 'aria-live': 'polite' });
  const logHost = el('div', { 'aria-live': 'polite' });
  const promptHost = el('div', { 'aria-live': 'polite' });

  const eventsCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'Run events' }),
    eventsHost,
  );
  const answerCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'answer.md' }),
    answerHost,
  );
  const logCard = el('section', { className: 'card' },
    el('h2', { className: 'section-title', textContent: 'agent.log (live)' }),
    logHost,
  );
  const promptCard = el('section', { className: 'card' },
    el('details', { className: 'op-card' },
      el('summary', { className: 'op-summary' }, el('span', { className: 'op-name', textContent: 'prompt.txt' })),
      el('div', { className: 'op-body' }, promptHost),
    ),
  );

  const approvalBanner = createApprovalBanner({ model, api, stream, viewer, runId: numericId });

  root.append(backLink, header, approvalBanner.element, errorBox, noticeBox, metaHost, steerHost, sayHost, eventsCard, answerCard, logCard, promptCard);

  let disposed = false;
  let isRunning = false;
  let currentStatus = null;
  let events = [];
  let logOffset = 0;
  let logText = '';
  let logPre = null;
  let tailBusy = false;
  let pendingTargetSize = 0;

  const showNotice = (msg) => {
    noticeBox.textContent = msg ?? '';
    noticeBox.hidden = !msg;
  };

  const renderLogSection = (host, text, truncated, emptyMsg) => {
    clearEl(host);
    if (text === null || text === undefined || text === '') {
      host.appendChild(el('p', { className: 'muted', textContent: emptyMsg }));
      return null;
    }
    if (truncated) {
      host.appendChild(el('p', { className: 'muted small', textContent: 'Output truncated to bounded tail.' }));
    }
    const pre = el('pre', { className: 'code-block log-pre', textContent: text });
    host.appendChild(pre);
    return pre;
  };

  const renderEvents = () => {
    clearEl(eventsHost);
    eventsHost.appendChild(renderDataTable(events, { emptyText: 'No events recorded for this run.' }));
  };

  const renderMeta = (run) => {
    clearEl(metaHost);
    const modelStr = run.tool || run.model || run.actual_model
      ? `${run.tool ?? '?'}:${run.actual_model ?? run.model ?? '?'}`
      : '—';
    const items = [
      ['Kind', run.kind],
      ['Name', run.name],
      ['Model', modelStr],
      ['Tokens', formatTokens(run)],
      ['Cost', formatCost(run.cost_usd)],
      ['Started', run.started_at ?? '—'],
      ['Ended', run.ended_at ?? '—'],
      ['Exit', run.exit_code ?? '—'],
      ['Repo', run.repo ?? '—'],
    ];
    if (run.session_id) items.push(['Session', run.session_id]);
    if (run.accumulated_usage && run.accumulated_usage.runs > 1) {
      const u = run.accumulated_usage;
      items.push(['Team round total', `${u.runs} runs · ${u.input_tokens} in / ${u.output_tokens} out · ${formatUsageCost(u)}`]);
    }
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

  const updateControls = () => {
    stopBtn.hidden = !(isRunning && runStopOp);

    clearEl(steerHost);
    const canSteer = canUseOperation(runSteerOp, viewerRole);
    if (isRunning && runSteerOp) {
      steerHost.hidden = false;
      const steerInput = el('input', {
        id: 'run-steer-input',
        type: 'text',
        className: 'input',
        placeholder: canSteer ? 'Send steering instruction to stop this turn and resume the session…' : 'Requires role: operator',
        'aria-label': 'Steer message',
        disabled: !canSteer,
      });
      const steerSubmit = el('button', { type: 'submit', className: 'btn btn-primary btn-sm', textContent: 'Steer', disabled: !canSteer });
      const steerForm = el('form', { className: 'inline-actions' },
        el('label', { for: 'run-steer-input', className: 'sr-only', textContent: 'Steer' }),
        steerInput,
        steerSubmit,
      );
      steerForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const message = steerInput.value.trim();
        if (!message) return;
        errorBox.hidden = true;
        showNotice('');
        steerSubmit.disabled = true;
        try {
          await api.callOperation(runSteerOp, { id: numericId, message });
          if (disposed) return;
          steerInput.value = '';
          showNotice('Steer sent: resuming session with new instructions.');
          await tailLogDelta();
        } catch (err) {
          if (!disposed) {
            errorBox.textContent = err.message ?? String(err);
            errorBox.hidden = false;
          }
        } finally {
          steerSubmit.disabled = false;
        }
      });
      steerHost.append(
        el('h2', { className: 'section-title', textContent: 'Steer running session' }),
        steerForm,
      );
    } else {
      steerHost.hidden = true;
    }

    clearEl(sayHost);
    if (sayOp && currentStatus) {
      sayHost.hidden = false;
      sayHost.append(
        el('h2', { className: 'section-title', textContent: isRunning ? 'Reply to running agent' : 'Continue run' }),
        renderOperationForm(sayOp, {
          api,
          prefill: { run_id: numericId },
          disabled: !canUseOperation(sayOp, viewerRole),
          onSuccess: async () => { await loadAll(); },
        }),
      );
    } else {
      sayHost.hidden = true;
    }
  };

  /** Incrementally fetch only new agent.log bytes since `logOffset` (driven by SSE `run_output`). */
  const tailLogDelta = async () => {
    if (!runLogOp || disposed) return;
    if (tailBusy) return;
    tailBusy = true;
    try {
      do {
        pendingTargetSize = 0;
        const chunk = await api.callOperation(runLogOp, { run_id: numericId, since: logOffset });
        if (disposed) return;
        if (chunk.log) {
          logText += chunk.log;
          if (!logPre) {
            logPre = renderLogSection(logHost, logText, false, 'No agent.log output yet.');
          } else {
            logPre.textContent = logText;
          }
        }
        if (typeof chunk.next_offset === 'number') logOffset = chunk.next_offset;
        if (chunk.answer !== null && chunk.answer !== undefined) {
          renderLogSection(answerHost, chunk.answer, chunk.answer_truncated, 'No answer.md yet.');
        }
      } while (!disposed && pendingTargetSize > logOffset);
    } catch { /* ignore transient delta error */ } finally {
      tailBusy = false;
    }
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
        logText = log.log ?? '';
        logOffset = typeof log.next_offset === 'number' ? log.next_offset : 0;
        logPre = renderLogSection(logHost, log.log, log.log_truncated, 'No agent.log output yet.');
        renderLogSection(promptHost, log.prompt, log.prompt_truncated, 'No prompt.txt recorded.');
      }

      const prevStatus = currentStatus;
      currentStatus = status;
      isRunning = status === 'running';
      if (prevStatus !== currentStatus) updateControls();
    } catch (err) {
      if (!disposed) {
        errorBox.textContent = err.message ?? String(err);
        errorBox.hidden = false;
      }
    }
  };

  stopBtn.addEventListener('click', async () => {
    if (!runStopOp || disposed) return;
    stopBtn.disabled = true;
    errorBox.hidden = true;
    showNotice('');
    try {
      const res = await api.callOperation(runStopOp, { id: numericId });
      if (!disposed) {
        showNotice(res?.stopped === false ? 'Stop sent; run is still terminating.' : 'Run stopped.');
        await loadAll();
      }
    } catch (err) {
      if (!disposed) {
        errorBox.textContent = err.message ?? String(err);
        errorBox.hidden = false;
      }
    } finally {
      stopBtn.disabled = false;
    }
  });

  refreshBtn.addEventListener('click', () => { loadAll(); });

  const unsubRun = stream.subscribe('run', (ev) => {
    if (disposed || Number(ev.id) !== numericId) return;
    loadAll();
  });

  const unsubOutput = stream.subscribe('run_output', (ev) => {
    if (disposed || Number(ev.run_id) !== numericId) return;
    const targetSize = Number(ev.size);
    if (Number.isFinite(targetSize) && targetSize > logOffset) {
      pendingTargetSize = Math.max(pendingTargetSize, targetSize);
      tailLogDelta();
    }
  });

  const unsubMsg = stream.subscribe('message', (ev) => {
    if (disposed) return;
    if (ev.owner_kind === 'run' && String(ev.owner_id) === String(numericId)) {
      if (!events.some((item) => item.id === ev.id)) {
        events = [...events, ev];
        renderEvents();
      }
    }
  });

  loadAll();

  return {
    element: root,
    cleanup: () => {
      disposed = true;
      approvalBanner.cleanup();
      unsubRun();
      unsubOutput();
      unsubMsg();
    },
  };
}
