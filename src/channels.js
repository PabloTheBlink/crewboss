/** Serve-owned channel protocol and durable outbound delivery. */
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { eventView } from './events.js';
import { executeScheduledOperation, serveOperationContext } from './operations.js';

export const CHANNEL_DELIVERY_INTERVAL_MS = 2_000;
const SEND_TIMEOUT_MS = 30_000;
const MAX_LINE_BYTES = 1_000_000;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (id) => typeof id === 'number' && Number.isFinite(id);
const idInLine = (line) => {
  const raw = line.match(/"id"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/)?.[1];
  const id = raw === undefined ? null : Number(raw);
  return validId(id) ? id : null;
};

const APPROVAL_REF_RE = /^approval:([1-9][0-9]*)$/;
const APPROVE_TEXT_RE = /^(?:y|yes|approve|approved|ok|si|sí|allow)(?:\s+([\s\S]+))?$/i;
const DENY_TEXT_RE = /^(?:n|no|deny|denied|reject|rejected|cancel|stop)(?:\s+([\s\S]+))?$/i;

function resolveChannelActor(store, channelName, from) {
  if (!object(from) || typeof from.id !== 'string' || !from.id.trim() || typeof from.name !== 'string' || !from.name.trim()) {
    throw new Error('missing or invalid from: expected {id, name}');
  }
  const identity = `${channelName}:${from.id.trim()}`;
  const user = store.getUserByIdentity(identity);
  if (!user) {
    throw new Error(`unknown sender identity '${identity}' (${from.name.trim()}); add it with: crewboss user identity-add <user> ${identity}`);
  }
  return { ...user, auth: `channel:${channelName}`, authenticated: true };
}

function parseApprovalReply(text) {
  const trimmed = text.trim();
  const yes = APPROVE_TEXT_RE.exec(trimmed);
  if (yes) return { approve: true, note: yes[1]?.trim() ?? '' };
  const no = DENY_TEXT_RE.exec(trimmed);
  if (no) return { approve: false, note: no[1]?.trim() ?? '' };
  throw new Error('approval reply must start with Yes or No');
}

export function startChannelDelivery(ctx, { timers = globalThis, clock = Date.now, stderr = process.stderr } = {}) {
  const peers = new Map();
  const inFlight = new Set();
  const sends = new Set();
  let stopped = false;
  let active = Promise.resolve();

  function attach(channel, child) {
    const name = channel.name;
    ctx.store.initChannel(name);
    const pending = new Map();
    const seen = new Set();
    let nextId = 1;
    let buffer = '';
    let discarding = false;
    const decoder = new StringDecoder('utf8');
    let closed = false;
    let peer;
    const log = (message) => {
      try {
        const dir = path.join(ctx.config.logsDir, 'channels');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, `${name}.log`), `${message}\n`);
      } catch (err) { stderr.write(`channel ${name}: ${err.message}\n`); }
    };
    const write = (value) => {
      if (closed || !child.stdin?.writable) throw new Error('channel is unavailable');
      child.stdin.write(`${JSON.stringify(value)}\n`);
    };
    const request = (message) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = timers.setTimeout(() => {
        pending.delete(id);
        reject(new Error('channel send timed out'));
      }, SEND_TIMEOUT_MS);
      timer?.unref?.();
      pending.set(id, { resolve, reject, timer });
      try { write({ ...message, id }); }
      catch (err) { timers.clearTimeout(timer); pending.delete(id); reject(err); }
    });
    const answer = (id, result, error = null) => {
      try { write(error ? { type: 'result', id, error } : { type: 'result', id, result }); }
      catch (err) { log(`response ${id}: ${err.message}`); }
    };
    const inbound = async (value) => {
      const id = value?.id;
      if (!object(value)) throw new Error('request must be an object');
      if (value.type === 'sent' || value.type === 'error') {
        const wait = pending.get(id);
        if (!wait) throw new Error('unknown response id');
        pending.delete(id);
        timers.clearTimeout(wait.timer);
        if (value.type === 'error') {
          if (typeof value.error !== 'string' || !value.error.trim()) wait.reject(new Error('invalid channel error'));
          else wait.reject(new Error(value.error));
        } else if (value.ref === null || typeof value.ref === 'string') wait.resolve(value.ref);
        else wait.reject(new Error('invalid sent response'));
        return;
      }
      if (!validId(id)) throw new Error('request id must be a finite number');
      if (seen.has(id)) { answer(id, null, 'duplicate request id'); return; }
      seen.add(id);
      if (value.type === 'call') {
        if (typeof value.operation !== 'string' || !object(value.input)) throw new Error('invalid call request');
        const actor = resolveChannelActor(ctx.store, name, value.from);
        ctx.refreshConfig?.();
        const result = await executeScheduledOperation(value.operation, value.input, serveOperationContext(ctx, { actor }));
        answer(id, result);
        return;
      }
      if (value.type === 'message') {
        if (typeof value.text !== 'string' || !value.text.trim()) {
          throw new Error('invalid message request');
        }
        if (value.reply_to !== undefined && value.reply_to !== null &&
          (typeof value.reply_to !== 'string' || !value.reply_to.trim())) throw new Error('invalid reply_to');
        const actor = resolveChannelActor(ctx.store, name, value.from);
        ctx.refreshConfig?.();
        if (value.reply_to) {
          const approvalMatch = APPROVAL_REF_RE.exec(value.reply_to.trim());
          if (approvalMatch) {
            const { approve, note } = parseApprovalReply(value.text);
            const approval = await executeScheduledOperation(
              'approval_answer',
              { id: Number(approvalMatch[1]), approve, ...(note ? { note } : {}) },
              serveOperationContext(ctx, { actor }),
            );
            answer(id, { approval_id: approval.id, status: approval.status, approval });
            return;
          }
        }
        let target;
        if (value.reply_to) {
          target = ctx.store.ownerForRef(name, value.reply_to);
          if (!target) throw new Error(`message ref not found: ${value.reply_to}`);
        } else if (object(value.target) && Object.keys(value.target).length === 1) {
          const [kind, ref] = Object.entries(value.target)[0];
          if (kind === 'run' && Number.isSafeInteger(ref) && ref > 0) target = { owner_kind: 'run', owner_id: ref };
          else if ((kind === 'team' || kind === 'task' || kind === 'member') && typeof ref === 'string' && ref.trim()) {
            target = { owner_kind: kind, owner_id: ref };
          }
        }
        if (!target) throw new Error('message needs a reply_to or target');
        const operation = { team: 'team_say', task: 'task_say', member: 'member_say', run: 'say' }[target.owner_kind];
        if (!operation) throw new Error('unsupported message owner');
        const input = target.owner_kind === 'run'
          ? { run_id: Number(target.owner_id), message: value.text }
          : { id: target.owner_id, text: value.text, author: actor.name };
        const result = await executeScheduledOperation(operation, input, serveOperationContext(ctx, { actor }));
        answer(id, { message_id: result.id });
        return;
      }
      throw new Error(`unknown request type: ${value.type}`);
    };
    const line = (raw) => {
      let value;
      try { value = JSON.parse(raw); }
      catch {
        log(`malformed JSON: ${raw.slice(0, 300)}`);
        const id = idInLine(raw);
        if (id !== null) answer(id, null, 'malformed JSON');
        return;
      }
      Promise.resolve().then(() => inbound(value)).catch((err) => {
        log(`invalid channel line: ${err.message}`);
        if (validId(value?.id) && value.type !== 'sent' && value.type !== 'error') answer(value.id, null, err.message);
      });
    };
    const onData = (chunk) => {
      buffer += decoder.write(chunk);
      if (discarding) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) { buffer = ''; return; }
        buffer = buffer.slice(newline + 1);
        discarding = false;
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES && !buffer.includes('\n')) {
        log('channel line too long');
        const id = idInLine(buffer);
        if (id !== null) answer(id, null, 'channel line too long');
        buffer = '';
        discarding = true;
        return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const raw = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (Buffer.byteLength(raw) > MAX_LINE_BYTES) {
          log('channel line too long');
          const id = idInLine(raw);
          if (id !== null) answer(id, null, 'channel line too long');
        } else if (raw) line(raw);
      }
    };
    const streamError = (err) => {
      log(`channel stream: ${err.message}`);
      peer?.close();
      try { child.kill('SIGTERM'); } catch { /* The supervisor will handle process exit. */ }
    };
    child.stdout?.on('data', onData);
    child.stdout?.on('error', streamError);
    child.stdin?.on?.('error', streamError);
    peer = { name, request, write, log, close: () => {
      if (closed) return;
      closed = true;
      child.stdout?.off('data', onData);
      child.stdout?.off('error', streamError);
      child.stdin?.off?.('error', streamError);
      for (const wait of pending.values()) { timers.clearTimeout(wait.timer); wait.reject(new Error('channel stopped')); }
      pending.clear();
      if (peers.get(name) === peer) peers.delete(name);
    } };
    peers.set(name, peer);
    return peer.close;
  }

  function pass() {
    if (stopped) return;
    ctx.refreshConfig?.();
    for (const [name, peer] of peers) {
      if (peers.get(name) !== peer) continue;
      const key = `channel_event_cursor:${name}`;
      const since = Number(ctx.store.getMeta(key) ?? 0);
      for (const event of ctx.store.listRunEvents({ since, direction: 'out' })) {
        if (peers.get(name) !== peer) break;
        try {
          if (['blocked', 'question', 'note', 'finished'].includes(event.kind)) {
            peer.write({ type: 'event', event: eventView(ctx.store, event) });
          }
          ctx.store.setMeta(key, String(event.id));
        } catch (err) { peer.log(`event ${event.id}: ${err.message}`); break; }
      }
      const approvalKey = `channel_approval_cursor:${name}`;
      const sinceApproval = Number(ctx.store.getMeta(approvalKey) ?? 0);
      const nowIso = new Date(clock()).toISOString();
      for (const approval of ctx.store.listApprovals({ status: 'pending', sinceId: sinceApproval, limit: 100, order: 'ASC' }, nowIso)) {
        if (peers.get(name) !== peer) break;
        try {
          peer.write({
            type: 'event',
            event: {
              kind: 'approval_requested',
              approval_id: approval.id,
              ref: `approval:${approval.id}`,
              run_id: approval.run_id,
              run_name: approval.run_name,
              member_name: approval.member_name,
              team: approval.team,
              action: approval.action,
              detail: approval.detail,
              expires_at: approval.expires_at,
              choices: ['Yes', 'No'],
              message: `Approval #${approval.id} requested: ${approval.action}`,
            },
          });
          ctx.store.setMeta(approvalKey, String(approval.id));
        } catch (err) { peer.log(`approval ${approval.id}: ${err.message}`); break; }
      }
      for (const message of ctx.store.undeliveredMessages(name, clock())) {
        const key = `${name}:${message.id}`;
        if (peers.get(name) !== peer || inFlight.has(key)) continue;
        inFlight.add(key);
        const attempt = (async () => {
          try {
            const owner = { kind: message.owner_kind, id: message.owner_id,
              name: message.owner_kind === 'team' ? message.team_name : message.task_title };
            const ref = await peer.request({ type: 'send', message: {
              message_id: message.id, owner,
              team: message.team_id ? { id: message.team_id, name: message.team_name } : null,
              task: message.owner_kind === 'task' ? { id: message.owner_id, title: message.task_title } : null,
              kind: message.kind, text: message.text, at: message.at,
            } });
            ctx.store.recordMessageDelivery(message.id, name, { ref, now: new Date(clock()).toISOString() });
          } catch (err) {
            if (!stopped) {
              ctx.store.recordMessageDelivery(message.id, name, { error: err.message, now: new Date(clock()).toISOString() });
              peer.log(`send ${message.id}: ${err.message}`);
            }
          } finally { inFlight.delete(key); }
        })().catch((err) => stderr.write(`channel ${name}: ${err.message}\n`));
        sends.add(attempt);
        attempt.then(() => sends.delete(attempt));
      }
    }
  }
  const tick = () => { if (!stopped) active = active.then(pass).catch((err) => stderr.write(`channel delivery: ${err.message}\n`)); };
  const interval = timers.setInterval(tick, CHANNEL_DELIVERY_INTERVAL_MS);
  interval?.unref?.();
  tick();
  return { attach, pass, stop: async () => {
    stopped = true;
    timers.clearInterval(interval);
    for (const peer of peers.values()) peer.close();
    await active;
    await Promise.allSettled([...sends]);
  } };
}
