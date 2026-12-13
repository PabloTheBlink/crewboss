/**
 * Single shared EventSource client for GET /api/stream.
 * Relies on native browser Last-Event-ID reconnection while in CONNECTING state,
 * and schedules exponential-backoff reconnects if EventSource enters CLOSED state.
 * Pure JS with injectable EventSource and timers so node:test can test it without a DOM.
 */

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

export function createEventStreamClient({
  url = '/api/stream',
  EventSourceImpl = globalThis.EventSource,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
  baseRetryMs = 1000,
  maxRetryMs = 30000,
  eventTypes = ['message', 'run', 'delivery', 'run_output', 'approval'],
} = {}) {
  const listeners = new Map();
  const statusListeners = new Set();

  let source = null;
  let state = 'idle';
  let lastEventId = null;
  let retryAttempt = 0;
  let retryTimer = null;
  let stopped = false;

  function setState(next) {
    if (state === next) return;
    state = next;
    for (const fn of [...statusListeners]) {
      try { fn(state, { lastEventId, retryAttempt }); } catch { /* ignore listener errors */ }
    }
  }

  function emit(type, payload, meta) {
    const exact = listeners.get(type);
    if (exact) {
      for (const fn of [...exact]) {
        try { fn(payload, meta); } catch { /* ignore listener errors */ }
      }
    }
    const wildcard = listeners.get('*');
    if (wildcard) {
      for (const fn of [...wildcard]) {
        try { fn(payload, meta); } catch { /* ignore listener errors */ }
      }
    }
  }

  function clearRetry() {
    if (retryTimer !== null) {
      clearTimeoutImpl(retryTimer);
      retryTimer = null;
    }
  }

  function teardownSource() {
    if (!source) return;
    try { source.close(); } catch { /* ignore */ }
    source = null;
  }

  function scheduleReconnect() {
    if (stopped || retryTimer !== null) return;
    const delay = Math.min(maxRetryMs, baseRetryMs * (2 ** retryAttempt));
    retryAttempt += 1;
    setState('reconnecting');
    retryTimer = setTimeoutImpl(() => {
      retryTimer = null;
      if (!stopped) openSource();
    }, delay);
  }

  function openSource() {
    if (stopped || !EventSourceImpl) {
      setState('closed');
      return;
    }
    teardownSource();
    setState(retryAttempt > 0 ? 'reconnecting' : 'connecting');

    const es = new EventSourceImpl(url);
    source = es;

    const onOpen = () => {
      if (source !== es || stopped) return;
      retryAttempt = 0;
      setState('open');
    };

    const onError = () => {
      if (source !== es || stopped) return;
      const readyState = es.readyState;
      if (readyState === CONNECTING) {
        // Browser is natively reconnecting with Last-Event-ID; keep the single EventSource.
        setState('reconnecting');
        return;
      }
      if (readyState === CLOSED) {
        teardownSource();
        scheduleReconnect();
        return;
      }
      setState('reconnecting');
    };

    es.addEventListener('open', onOpen);
    es.addEventListener('error', onError);
    if (es.readyState === OPEN) onOpen();

    for (const type of eventTypes) {
      es.addEventListener(type, (ev) => {
        if (source !== es || stopped) return;
        if (state !== 'open') onOpen();
        if (ev.lastEventId) lastEventId = ev.lastEventId;
        let data;
        try {
          data = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        } catch {
          return;
        }
        emit(type, data, { type, id: ev.lastEventId ?? null });
      });
    }
  }

  function connect() {
    if (source && !stopped) return;
    stopped = false;
    clearRetry();
    openSource();
  }

  function close() {
    stopped = true;
    clearRetry();
    teardownSource();
    setState('closed');
  }

  function subscribe(type, handler) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(handler);
    return () => {
      const set = listeners.get(type);
      if (set) {
        set.delete(handler);
        if (set.size === 0) listeners.delete(type);
      }
    };
  }

  function onStatus(handler) {
    statusListeners.add(handler);
    return () => { statusListeners.delete(handler); };
  }

  return {
    connect,
    close,
    subscribe,
    onStatus,
    get state() { return state; },
    get lastEventId() { return lastEventId; },
    get retryAttempt() { return retryAttempt; },
  };
}
