/** Shared Server-Sent Events poller for `GET /api/stream`. */
import { runFile, safeFileSize } from './rundir.js';

export const STREAM_POLL_INTERVAL_MS = 1_000;
export const STREAM_HEARTBEAT_MS = 25_000;
export const STREAM_OUTPUT_THROTTLE_MS = 1_000;
const BATCH_LIMIT = 200;
const CURSOR_RE = /^(\d+):(\d+):(\d+):(\d+):(\d+)$/;

export function formatCursor(cursor) {
  return `${cursor.message}:${cursor.runStart}:${cursor.runEnd}:${cursor.delivery}:${cursor.approval ?? 0}`;
}

export function parseCursor(raw) {
  if (typeof raw !== 'string') return null;
  const match = CURSOR_RE.exec(raw.trim());
  if (!match) return null;
  const [, message, runStart, runEnd, delivery, approval] = match;
  const parsed = {
    message: Number(message),
    runStart: Number(runStart),
    runEnd: Number(runEnd),
    delivery: Number(delivery),
    approval: Number(approval),
  };
  if (!Object.values(parsed).every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  return parsed;
}

function ownerForRun(row) {
  if (row.kind === 'task') return { kind: 'task', id: row.task_id ?? null, name: row.name };
  if (row.kind === 'team') return { kind: 'team', id: row.team_id ?? null, name: row.name };
  if (row.kind === 'member') return { kind: 'member', id: row.member_id ?? null, name: row.name };
  return { kind: 'agent', id: row.member_id ?? null, name: row.name };
}

function formatRunEvent(row, phase) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    status: row.status,
    phase,
    owner: ownerForRun(row),
    task_id: row.task_id ?? null,
    team_id: row.team_id ?? null,
    member_id: row.member_id ?? null,
    notify: row.notify ?? null,
    tool: row.tool ?? null,
    model: row.model ?? null,
    started_at: row.started_at,
    ended_at: row.ended_at ?? null,
    exit_code: row.exit_code ?? null,
    duration_ms: row.duration_ms ?? null,
    summary: row.summary ?? null,
  };
}

function formatDeliveryEvent(row) {
  return {
    message_id: row.message_id,
    channel: row.channel,
    status: row.delivered_at ? 'delivered' : 'failed',
    ref: row.ref ?? null,
    delivered_at: row.delivered_at ?? null,
    attempts: row.attempts,
    last_error: row.last_error ?? null,
    last_attempt_at: row.last_attempt_at ?? null,
  };
}

function formatSseFrame(id, event, data) {
  return `${id !== null && id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Start one shared store poller and heartbeat loop for SSE clients.
 * Observes SQLite directly (messages, runs, message_deliveries) using indexed cursors
 * so work executed in detached child processes is visible without in-process hooks,
 * and watches active runs' agent.log sizes to emit throttled `run_output` notifications.
 */
export function startEventStream(store, {
  timers = globalThis,
  pollIntervalMs = STREAM_POLL_INTERVAL_MS,
  heartbeatMs = STREAM_HEARTBEAT_MS,
  outputThrottleMs = STREAM_OUTPUT_THROTTLE_MS,
  clock = Date.now,
  logsDir = null,
  getLogsDir = null,
  stderr = process.stderr,
} = {}) {
  const clients = new Set();
  const outputState = new Map();
  let stopped = false;

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    client.closed = true;
    client.cleanup?.();
  }

  function writeClient(client, chunk) {
    if (client.closed) return false;
    try {
      client.res.write(chunk);
      return true;
    } catch {
      removeClient(client);
      return false;
    }
  }

  function deliverBatch(targetClients) {
    if (!targetClients.length || stopped) return false;
    const minMessage = Math.min(...targetClients.map((c) => c.cursor.message));
    const minRunStart = Math.min(...targetClients.map((c) => c.cursor.runStart));
    const minRunEnd = Math.min(...targetClients.map((c) => c.cursor.runEnd));
    const minDelivery = Math.min(...targetClients.map((c) => c.cursor.delivery));
    const minApproval = Math.min(...targetClients.map((c) => c.cursor.approval ?? 0));

    store.expireApprovals?.(new Date(clock()).toISOString());
    const messages = store.listStreamMessages(minMessage, BATCH_LIMIT);
    const runStarts = store.listStreamRunStarts(minRunStart, BATCH_LIMIT);
    const runEnds = store.listStreamRunEnds(minRunEnd, BATCH_LIMIT);
    const deliveries = store.listStreamDeliveries(minDelivery, BATCH_LIMIT);
    const approvals = store.listStreamApprovals?.(minApproval, BATCH_LIMIT) ?? [];

    for (const row of messages) {
      for (const client of targetClients) {
        if (client.closed || row.id <= client.cursor.message) continue;
        client.cursor.message = row.id;
        writeClient(client, formatSseFrame(formatCursor(client.cursor), 'message', row));
      }
    }

    for (const row of runStarts) {
      for (const client of targetClients) {
        if (client.closed || row.id <= client.cursor.runStart) continue;
        client.cursor.runStart = row.id;
        // Finished runs are emitted by the ended_seq loop so each finish is delivered once.
        if (row.ended_seq > 0) continue;
        writeClient(client, formatSseFrame(formatCursor(client.cursor), 'run', formatRunEvent(row, 'started')));
      }
    }

    for (const row of runEnds) {
      for (const client of targetClients) {
        if (client.closed || row.ended_seq <= client.cursor.runEnd) continue;
        client.cursor.runEnd = row.ended_seq;
        writeClient(client, formatSseFrame(formatCursor(client.cursor), 'run', formatRunEvent(row, 'finished')));
      }
    }

    for (const row of deliveries) {
      for (const client of targetClients) {
        if (client.closed || row.updated_seq <= client.cursor.delivery) continue;
        client.cursor.delivery = row.updated_seq;
        writeClient(client, formatSseFrame(formatCursor(client.cursor), 'delivery', formatDeliveryEvent(row)));
      }
    }

    for (const row of approvals) {
      for (const client of targetClients) {
        if (client.closed || row.updated_seq <= (client.cursor.approval ?? 0)) continue;
        client.cursor.approval = row.updated_seq;
        const { updated_seq: _seq, ...payload } = row;
        writeClient(client, formatSseFrame(formatCursor(client.cursor), 'approval', payload));
      }
    }

    return messages.length === BATCH_LIMIT
      || runStarts.length === BATCH_LIMIT
      || runEnds.length === BATCH_LIMIT
      || deliveries.length === BATCH_LIMIT
      || approvals.length === BATCH_LIMIT;
  }

  function checkRunOutputs(targetClients) {
    if (!targetClients.length || stopped) return;
    const resolvedLogsDir = typeof getLogsDir === 'function' ? getLogsDir() : logsDir;
    if (!resolvedLogsDir) return;
    const activeRuns = store.listRunningRounds();
    const activeIds = new Set(activeRuns.map((r) => r.id));
    for (const id of [...outputState.keys()]) {
      if (!activeIds.has(id)) outputState.delete(id);
    }
    const nowMs = Number(clock());
    for (const run of activeRuns) {
      if (!run.log_dir) continue;
      const file = runFile(run, resolvedLogsDir, 'agent.log');
      if (!file) continue;
      const size = safeFileSize(file);
      if (size === null) continue;
      const prev = outputState.get(run.id);
      if (!prev) {
        if (size > 0) {
          outputState.set(run.id, { size, lastEmitMs: nowMs });
          const frame = formatSseFrame(null, 'run_output', { run_id: run.id, size });
          for (const client of targetClients) writeClient(client, frame);
        } else {
          outputState.set(run.id, { size: 0, lastEmitMs: -Infinity });
        }
        continue;
      }
      if (size !== prev.size && nowMs - prev.lastEmitMs >= outputThrottleMs) {
        outputState.set(run.id, { size, lastEmitMs: nowMs });
        const frame = formatSseFrame(null, 'run_output', { run_id: run.id, size });
        for (const client of targetClients) writeClient(client, frame);
      }
    }
  }

  function poll() {
    if (stopped || clients.size === 0) return;
    try {
      const active = [...clients];
      let more = true;
      let rounds = 0;
      while (more && rounds < 20 && !stopped) {
        more = deliverBatch(active.filter((c) => !c.closed));
        rounds += 1;
      }
      checkRunOutputs(active.filter((c) => !c.closed));
    } catch (err) {
      stderr.write(`crewboss serve: stream poll warning: ${err.message}\n`);
    }
  }

  function heartbeat() {
    if (stopped || clients.size === 0) return;
    for (const client of [...clients]) {
      writeClient(client, ': heartbeat\n\n');
    }
  }

  const pollTimer = timers.setInterval(poll, pollIntervalMs);
  pollTimer?.unref?.();
  const heartbeatTimer = timers.setInterval(heartbeat, heartbeatMs);
  heartbeatTimer?.unref?.();

  /** Attach an authorized HTTP SSE request/response pair; returns false if Last-Event-ID is invalid. */
  function attach(req, res, securityHeaders = {}) {
    const rawLastId = req.headers['last-event-id'];
    let cursor;
    if (rawLastId !== undefined && String(rawLastId).trim() !== '') {
      cursor = parseCursor(String(rawLastId));
      if (!cursor) return false;
    } else {
      cursor = store.streamCursor();
    }

    req.socket?.setNoDelay?.(true);
    res.writeHead(200, {
      ...securityHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const client = { req, res, cursor, closed: false, cleanup: null };
    const onDisconnect = () => removeClient(client);
    req.on?.('aborted', onDisconnect);
    res.on?.('close', onDisconnect);
    res.on?.('error', onDisconnect);
    client.cleanup = () => {
      req.off?.('aborted', onDisconnect);
      res.off?.('close', onDisconnect);
      res.off?.('error', onDisconnect);
    };

    clients.add(client);
    if (!writeClient(client, 'retry: 3000\n: connected\n\n')) return true;

    // If resuming via Last-Event-ID, replay missed events immediately without waiting for the next tick.
    if (rawLastId !== undefined && String(rawLastId).trim() !== '') {
      let more = true;
      let rounds = 0;
      while (more && rounds < 20 && !client.closed && !stopped) {
        more = deliverBatch([client]);
        rounds += 1;
      }
    }
    return true;
  }

  function stop() {
    stopped = true;
    timers.clearInterval(pollTimer);
    timers.clearInterval(heartbeatTimer);
    for (const client of [...clients]) {
      removeClient(client);
      try { client.res.end(); } catch { /* Ignore closed response during shutdown. */ }
    }
  }

  return {
    attach,
    poll,
    heartbeat,
    stop,
    get clientCount() { return clients.size; },
  };
}
