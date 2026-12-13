/**
 * Sync extensions coordinator: builds configured extensions (`file` or `command`), flushes
 * the durable outbox with retry/backoff, pulls external changes, and merges project display names.
 * The local store is always the source of truth; a failing extension never blocks crewboss.
 */
import { ConfigError, UnsupportedError } from '../errors.js';
import { isoNow } from '../rundir.js';
import { CommandSync } from './command.js';
import { makeFileSync } from './file.js';

export { CommandSync } from './command.js';
export { FileSync, makeFileSync, renderMarkdown } from './file.js';

const MINUTES = 60_000;
/**
 * Retry backoff in minutes by attempt count (0-indexed before increment):
 * - 1st failure (from caller best-effort push) -> 0 min so the next the scheduler retries immediately.
 * - 2nd failure -> 5 min, 3rd -> 15 min, 4th+ -> 60 min.
 */
const RETRY_BACKOFF_MINUTES = [0, 5, 15, 60];

export function makeSyncExtension(entry, root, { spawn, kill, now } = {}) {
  if (entry.type === 'file') return makeFileSync(entry, root, { ...(now ? { now } : {}) });
  if (entry.type === 'command') return new CommandSync(entry, root, { spawn, kill });
  throw new ConfigError(`unknown sync type '${entry.type}'`);
}

export function syncExtensionNames(config) {
  return (config?.sync ?? []).map((entry) => entry.name);
}

function buildExtensionsMap(config, { extensions = null, spawn, kill, now } = {}) {
  if (extensions) {
    if (extensions instanceof Map) return extensions;
    return new Map(Object.entries(extensions));
  }
  const map = new Map();
  for (const entry of config?.sync ?? []) {
    map.set(entry.name, makeSyncExtension(entry, config.root, { spawn, kill, now }));
  }
  return map;
}

function taskWirePayload(task) {
  return {
    id: task.id,
    project: task.project ?? '',
    title: task.title,
    notes: task.notes ?? '',
    status: task.status,
    priority: task.priority ?? 'medium',
    assignee: task.member_name ?? null,
    due: task.due ?? null,
    created_at: task.created_at,
    updated_at: task.updated_at,
    done_at: task.done_at ?? null,
  };
}

function nextRetryIso(nowDate, priorAttempts) {
  const mins = RETRY_BACKOFF_MINUTES[Math.min(priorAttempts, RETRY_BACKOFF_MINUTES.length - 1)];
  return new Date(nowDate.getTime() + mins * MINUTES).toISOString();
}

/**
 * Findings store local task ids, but an extension only understands its own refs. Swap each one
 * for the ref synced to that extension and drop it when there is none: sending a local id makes
 * remote validators reject the whole report, so the link is lost either way but the report survives.
 */
function findingsWithExtensionRefs(payload, store, extension) {
  if (!Array.isArray(payload?.findings)) return payload;
  return {
    ...payload,
    findings: payload.findings.map((finding) => {
      if (!finding || typeof finding !== 'object' || finding.task === undefined) return finding;
      const { task, ...rest } = finding;
      const ref = task === null ? null : store.getTaskRef(task, extension);
      return ref ? { ...rest, task: ref } : rest;
    }),
  };
}

/**
 * Best-effort delivery of due outbox entries. Never throws: extension errors are logged to
 * `stderr` and recorded on the outbox row for retry by the scheduler.
 * Returns `{ delivered, failed, reportRef, reportRefs }`.
 */
export async function flushOutbox(config, store, {
  now = () => new Date(), stderr = process.stderr, extensions = null, spawn, kill,
} = {}) {
  const extMap = buildExtensionsMap(config, { extensions, spawn, kill, now });
  if (!extMap.size) return { delivered: 0, failed: 0, reportRef: null, reportRefs: new Map() };

  const nowDate = now();
  const nowIso = nowDate.toISOString();
  const pending = store.listPendingOutbox({ due: nowIso });
  const failedTasks = new Set();
  const reportRefs = new Map();
  let delivered = 0;
  let failed = 0;
  let reportRef = null;

  for (const entry of pending) {
    const ext = extMap.get(entry.extension);
    if (!ext) continue;
    const taskKey = entry.task_id ? `${entry.extension}:${entry.task_id}` : null;
    if (taskKey && failedTasks.has(taskKey)) continue;

    try {
      if (entry.op === 'upsert_task') {
        const task = store.getTask(entry.task_id);
        if (!task) {
          store.markOutboxDelivered(entry.id, nowIso);
          delivered += 1;
          continue;
        }
        const existingRef = store.getTaskRef(task.id, entry.extension);
        const res = await ext.upsertTask({ task: taskWirePayload(task), ref: existingRef });
        store.setTaskRef(task.id, entry.extension, res.ref, nowIso);
        store.markOutboxDelivered(entry.id, nowIso);
        delivered += 1;
      } else if (entry.op === 'comment_task') {
        const task = store.getTask(entry.task_id);
        if (!task) {
          store.markOutboxDelivered(entry.id, nowIso);
          delivered += 1;
          continue;
        }
        let ref = store.getTaskRef(task.id, entry.extension);
        if (!ref) {
          if (store.hasPendingUpsert(entry.extension, task.id)) continue;
          const upserted = await ext.upsertTask({ task: taskWirePayload(task), ref: null });
          ref = upserted.ref;
          store.setTaskRef(task.id, entry.extension, ref, nowIso);
        }
        await ext.commentTask({
          ref,
          author: entry.payload.author ?? '',
          body: entry.payload.body ?? '',
          created_at: entry.payload.created_at,
        });
        store.markOutboxDelivered(entry.id, nowIso);
        delivered += 1;
      } else if (entry.op === 'publish_report') {
        const ref = await ext.publishReport(findingsWithExtensionRefs(entry.payload, store, entry.extension));
        if (ref !== undefined && ref !== null) {
          reportRefs.set(entry.id, ref);
          if (reportRef === null) reportRef = ref;
        }
        store.markOutboxDelivered(entry.id, nowIso);
        delivered += 1;
      }
    } catch (err) {
      if (err instanceof UnsupportedError) {
        store.markOutboxDelivered(entry.id, nowIso);
        delivered += 1;
      } else {
        failed += 1;
        if (taskKey) failedTasks.add(taskKey);
        store.recordOutboxError(entry.id, err.message, { nextAttemptAt: nextRetryIso(nowDate, entry.attempts) });
        stderr.write(`sync ${entry.extension} ${entry.op}: ${err.message}\n`);
      }
    }
  }

  return { delivered, failed, reportRef, reportRefs };
}

/**
 * Pull external changes from every configured extension that supports `changes {since}`.
 * New refs create store tasks; existing refs update only when remote `updated_at` is newer.
 * Never throws: failing extensions log a warning to `stderr` and are skipped.
 */
export async function pullSync(config, store, {
  now = () => new Date(), stderr = process.stderr, extensions = null, spawn, kill,
} = {}) {
  const extMap = buildExtensionsMap(config, { extensions, spawn, kill, now });
  if (!extMap.size) return { created: 0, updated: 0, skipped: 0 };

  const allNames = [...extMap.keys()];
  const nowIso = now().toISOString();
  let created = 0;
  let updated = 0;
  let skipped = 0;

  for (const [name, ext] of extMap) {
    if (typeof ext.changes !== 'function') continue;
    const since = store.getSyncCursor(name);
    let result;
    try {
      result = await ext.changes({ since });
    } catch (err) {
      if (err instanceof UnsupportedError) continue;
      stderr.write(`sync ${name} changes: ${err.message}\n`);
      continue;
    }
    const otherExtensions = allNames.filter((n) => n !== name);
    for (const remote of result.tasks) {
      const outcome = store.applyPulledTask(name, remote, {
        now: nowIso,
        otherExtensions,
        warn: (msg) => stderr.write(`sync ${name}: ${msg}\n`),
      });
      if (outcome.action === 'created') created += 1;
      else if (outcome.action === 'updated') updated += 1;
      else skipped += 1;
    }
    if (result.cursor !== undefined) store.setSyncCursor(name, result.cursor, nowIso);
  }

  if ((created > 0 || updated > 0) && allNames.length > 1) {
    await flushOutbox(config, store, { now, stderr, extensions: extMap, spawn, kill });
  }
  return { created, updated, skipped };
}

/**
 * Projects from the store merged with any project display names reported by sync extensions.
 * Failing or unsupported extensions are ignored.
 */
export async function listSyncProjects(config, store, { extensions = null, spawn, kill } = {}) {
  const byId = new Map(store.listProjects().map((p) => [p.id, p.name]));
  const extMap = buildExtensionsMap(config, { extensions, spawn, kill });
  for (const ext of extMap.values()) {
    if (typeof ext.listProjects !== 'function') continue;
    try {
      for (const project of await ext.listProjects()) {
        byId.set(String(project.id), String(project.name));
      }
    } catch {
      // Optional / best-effort: store projects remain available.
    }
  }
  return [...byId.entries()].map(([id, name]) => ({ id, name }));
}
