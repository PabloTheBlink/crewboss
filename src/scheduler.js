/** One scheduler pass: sync, watches, detached due work, and daily tidy. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

import { recordFinished } from './events.js';
import { acquireLock, isLockHeld } from './lock.js';
import { isBriefDue } from './prompts.js';
import {
  isTaskDue, spawnMemberRun, spawnTaskRun, spawnTeamRun, syncConfigTasks,
} from './recurring.js';
import { openStore } from './store.js';
import { flushOutbox, pullSync } from './sync/index.js';
import { BIN_PATH } from './units.js';
import { runWatch } from './watches.js';
import { tidyTasks } from './tasks.js';

const MINUTES = 60_000;
const SYNC_PULL_INTERVAL = 5 * MINUTES;
const RR_CURSOR_KEY = 'scheduler_rr_cursor';
const LOCK_GROUPS = [
  ['task', 'tasks'],
  ['member', 'members'],
  ['team', 'teams'],
];

function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Count active scheduled runs (task/member/team rounds + held locks + launched queued agents) without double-counting. */
function countActiveScheduledRuns(config, db, lockOptions = {}) {
  const active = new Set();
  for (const run of db.listRunningRounds()) {
    if (run.kind === 'task') active.add(`task:${run.task_id ?? run.id}`);
    else if (run.kind === 'member') active.add(`member:${run.member_id ?? run.id}`);
    else if (run.kind === 'team') active.add(`team:${run.team_id ?? run.id}`);
  }
  if (config.logsDir) {
    for (const [kind, dirName] of LOCK_GROUPS) {
      const dir = path.join(config.logsDir, dirName);
      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw err;
      }
      for (const entry of entries) {
        if (!entry.endsWith('.lock')) continue;
        if (isLockHeld(path.join(dir, entry), lockOptions)) {
          active.add(`${kind}:${entry.slice(0, -'.lock'.length)}`);
        }
      }
    }
  }
  return active.size + db.countLaunchedQueuedAgents();
}

function launchQueuedAgents(config, db, {
  spawn = nodeSpawn, env = process.env, stderr, now, queuedAgents = null, maxSlots,
}) {
  const slots = Math.max(0, maxSlots);
  if (!slots) return 0;
  const pending = queuedAgents ? queuedAgents.slice(0, slots) : db.listQueuedAgents({ limit: slots });
  let launched = 0;
  for (const queued of pending) {
    const args = ['--config', config.path, 'agent', queued.options.persona, queued.task, '--run-id', String(queued.run_id)];
    if (queued.options.member) args.push('--member', queued.options.member);
    for (const [key, flag] of [['size', '--size'], ['mode', '--mode'], ['model', '--model'], ['dir', '--dir'], ['attachment', '--attachment']]) {
      if (queued.options[key] !== undefined) args.push(flag, queued.options[key]);
    }
    if (queued.options.allowPaid) args.push('--allow-paid');
    if (queued.options.dryRun) args.push('--dry-run');
    if (queued.options.resumeSession) {
      const sid = typeof queued.options.resumeSession === 'string'
        ? queued.options.resumeSession
        : queued.options.resumeSession.id;
      if (sid) args.push('--resume-session', sid);
    }
    if (queued.notify) args.push('--notify', queued.notify);
    const childEnv = { ...env, CREWBOSS_CONFIG: config.path };
    delete childEnv.CREWBOSS_RUN_ID;
    const fail = (err) => {
      try {
        const run = db.getRun(queued.run_id);
        if (run?.status !== 'running') return;
        db.finishRun(queued.run_id, { status: 'error', exitCode: 1, summary: err.message });
        recordFinished(db, queued.run_id);
      } catch { /* The scheduler store may already be closing. */ }
    };
    try {
      const child = spawn(process.execPath, [BIN_PATH, ...args], {
        cwd: config.root, stdio: 'ignore', detached: true, env: childEnv,
      });
      child.on?.('error', fail);
      child.on?.('close', (code) => { if (code !== 0) fail(new Error(`detached process exited with code ${code}`)); });
      if (!Number.isSafeInteger(child.pid) || child.pid < 1) throw new Error('detached process has no PID');
      child.unref?.();
      db.markQueuedAgentLaunched(queued.run_id, child.pid, now.toISOString());
      launched += 1;
    } catch (err) {
      fail(err);
      stderr.write(`agent run ${queued.run_id}: spawn warning: ${err.message}\n`);
    }
  }
  return launched;
}

export async function schedulerPass(config, options = {}) {
  const db = options.store ?? openStore(config.root);
  const release = acquireLock(path.join(config.logsDir, 'scheduler.lock'), options.lock ?? {});
  const stderr = options.stderr ?? process.stderr;
  try {
    if (!release) return 0;
    const now = new Date((options.clock ?? Date.now)());
    const nowIso = now.toISOString();

    db.reapOrphanRounds(config.logsDir, options.lock ?? {});
    db.expireApprovals?.(nowIso);
    syncConfigTasks(db, config, now);
    if (config.tidy?.stale_after_days !== undefined) {
      const day = localDay(now);
      const last = db.getMeta('last_tidy_at');
      const lastDay = last ? new Date(last) : null;
      const sameDay = lastDay && !Number.isNaN(lastDay.getTime())
        && localDay(lastDay) === day;
      if (now.getHours() >= 7 && !sameDay) {
        tidyTasks(db, config.tidy.stale_after_days, { now: () => now, syncExtensions: (config.sync ?? []).map((entry) => entry.name) });
        db.setMeta('last_tidy_at', nowIso);
      }
    }

    // Sync extensions: retry/deliver pending pushes and pull external changes (never blocks the scheduler).
    const syncOpts = {
      now: () => now,
      stderr,
      extensions: options.syncExtensions ?? null,
      spawn: options.syncSpawn,
      kill: options.syncKill,
    };
    await flushOutbox(config, db, syncOpts);
    if (options.pullSyncDue !== false) await pullSync(config, db, syncOpts);

    // 1. Sensors (watches) run cheap read-only checks first so changes can wake teams in this pass.
    for (const watch of db.listWatches({ due: nowIso })) {
      if (db.getTeam(watch.team_id)?.paused_at) continue;
      await runWatch(config, db, watch, {
        now,
        stderr,
        ...(options.watchSpawn ? { spawnProcess: options.watchSpawn } : {}),
        ...(options.watchKill ? { kill: options.watchKill } : {}),
        env: options.env ?? process.env,
      });
    }

    const lockOptions = options.lock ?? {};
    const maxParallel = config.policy?.maxParallelAgents ?? 3;
    let slots = Math.max(0, maxParallel - countActiveScheduledRuns(config, db, lockOptions));
    if (slots <= 0) return 0;

    const errorBackoffMinutes = config.policy?.errorBackoffMinutes ?? 30;
    const workIntervalMinutes = config.policy?.memberWorkIntervalMinutes ?? 60;
    const runSpawn = (label, fn) => () => {
      try {
        fn();
        return true;
      } catch (err) {
        stderr.write(`${label}: spawn warning: ${err.message}\n`);
        return false;
      }
    };

    // 2. Collect due recurring tasks, each guarded by its own lock.
    const dueTasks = [];
    for (const task of db.listTasks({ recurring: true, status: 'open', includeRetired: false })) {
      if (!isTaskDue(task, now)) continue;
      if (db.isInErrorBackoff('task', task.id, { now: nowIso, baseMinutes: errorBackoffMinutes })) continue;
      if (isLockHeld(path.join(config.logsDir, 'tasks', `${task.id}.lock`), lockOptions)) continue;
      dueTasks.push(runSpawn(`task ${task.id}`, () => (
        options.spawnTask
          ? options.spawnTask(config, task.id, false)
          : spawnTaskRun(config, task.id, { spawn: options.spawn, env: options.env })
      )));
    }

    // 3. Collect due team rounds (including daily briefs) and member shifts, each guarded by its own lock.
    // Owners with an unread incoming user message go into the first-priority bucket ahead of other work.
    const dueTeamsMap = new Map();
    for (const team of db.listDueTeams(nowIso, { errorBackoffMinutes, workIntervalMinutes })) {
      dueTeamsMap.set(team.id, team);
    }
    for (const team of db.listTeams()) {
      if (!isBriefDue(team, now) || dueTeamsMap.has(team.id)) continue;
      const lastRun = db.listRuns({ kind: 'team', teamId: team.id, limit: 1 })[0];
      if (lastRun && (lastRun.status === 'error' || lastRun.status === 'skipped')
        && now.getTime() - Date.parse(lastRun.started_at) < 60 * MINUTES) continue;
      dueTeamsMap.set(team.id, team);
    }
    const userTeams = [];
    const dueTeams = [];
    for (const team of dueTeamsMap.values()) {
      if (isLockHeld(path.join(config.logsDir, 'teams', `${team.id}.lock`), lockOptions)) continue;
      const run = runSpawn(`team ${team.id}`, () => (
        options.spawnTeam
          ? options.spawnTeam(config, team.id, false)
          : spawnTeamRun(config, team.id, { spawn: options.spawn, env: options.env })
      ));
      if (db.hasUnreadUserMessage('team', team.id)) userTeams.push(run);
      else dueTeams.push(run);
    }

    const userMembers = [];
    const dueMembers = [];
    for (const member of db.listDueMembers({ now: nowIso, workIntervalMinutes, errorBackoffMinutes })) {
      if (isLockHeld(path.join(config.logsDir, 'members', `${member.id}.lock`), lockOptions)) continue;
      const run = runSpawn(`member ${member.name}`, () => (
        options.spawnMember
          ? options.spawnMember(config, member.name, false)
          : spawnMemberRun(config, member.name, { spawn: options.spawn, env: options.env })
      ));
      if (db.hasUnreadUserMessage('member', member.id)) userMembers.push(run);
      else dueMembers.push(run);
    }

    const queuedAgents = db.listQueuedAgents({ limit: slots + 1 });
    const allDueMembers = [...userMembers, ...dueMembers];
    const allDueTeams = [...userTeams, ...dueTeams];
    const totalPending = queuedAgents.length + dueTasks.length + allDueMembers.length + allDueTeams.length;
    if (totalPending === 0) return 0;

    const rawCursor = Number(db.getMeta(RR_CURSOR_KEY));
    const storedCursor = Number.isInteger(rawCursor) && rawCursor >= 0 && rawCursor < 3 ? rawCursor : 0;

    if (totalPending <= slots) {
      launchQueuedAgents(config, db, {
        spawn: options.agentSpawn ?? options.spawn,
        env: options.env,
        stderr,
        now,
        queuedAgents,
        maxSlots: slots,
      });
      for (const bucket of [dueTasks, allDueMembers, allDueTeams]) {
        for (const run of bucket) run();
      }
      if (storedCursor !== 0) db.setMeta(RR_CURSOR_KEY, '0');
      return 0;
    }

    // 4. Contended pass: user-answering work first (teams before members), never exceeding the global cap.
    for (const run of [...userTeams, ...userMembers]) {
      if (slots <= 0) break;
      if (run()) slots -= 1;
    }
    if (slots <= 0) return 0;

    // 5. Launch child agents queued from sandboxed runs with remaining slots.
    slots -= launchQueuedAgents(config, db, {
      spawn: options.agentSpawn ?? options.spawn,
      env: options.env,
      stderr,
      now,
      queuedAgents,
      maxSlots: slots,
    });
    if (slots <= 0) return 0;

    // 6. Dispatch remaining due work: all of it if it fits, or persisted round-robin (tasks -> teams -> members).
    const queues = [dueTasks, dueTeams, dueMembers];
    let remaining = dueTasks.length + dueTeams.length + dueMembers.length;
    if (remaining === 0) return 0;

    if (remaining <= slots) {
      for (const bucket of [dueTasks, dueMembers, dueTeams]) {
        for (const run of bucket) run();
      }
      if (storedCursor !== 0) db.setMeta(RR_CURSOR_KEY, '0');
      return 0;
    }

    let idx = storedCursor;
    let dispatched = 0;
    let lastDispatchedIdx = storedCursor;
    while (slots > 0 && remaining > 0) {
      const bucket = queues[idx];
      if (bucket.length > 0) {
        const run = bucket.shift();
        remaining -= 1;
        if (run()) {
          slots -= 1;
          dispatched += 1;
          lastDispatchedIdx = idx;
        }
      }
      idx = (idx + 1) % queues.length;
    }

    if (dispatched > 0) {
      db.setMeta(RR_CURSOR_KEY, String((lastDispatchedIdx + 1) % queues.length));
    }

    return 0;
  } finally {
    release?.();
    if (!options.store) db.close();
  }
}

/** Run at startup, every minute, and after due-work API writes. */
export function startScheduler(config, {
  pass = schedulerPass, beforePass = () => {}, onPassComplete = () => {},
  timers = globalThis, stderr = process.stderr, clock = Date.now, ...options
} = {}) {
  let currentConfig = config;
  let running = false;
  let pending = false;
  let stopped = false;
  let active = Promise.resolve();
  let lastPullAt = null;
  const trigger = () => {
    if (stopped) return active;
    if (running) { pending = true; return active; }
    running = true;
    active = (async () => {
      do {
        pending = false;
        const startedMs = clock();
        let passError = null;
        try {
          beforePass();
          const pullSyncDue = lastPullAt === null || startedMs - lastPullAt >= SYNC_PULL_INTERVAL;
          if (pullSyncDue) lastPullAt = startedMs;
          await pass(currentConfig, { ...options, pullSyncDue, stderr });
        } catch (err) {
          passError = err;
          stderr.write(`crewboss serve: scheduler warning: ${err.message}\n`);
        }
        const endedMs = clock();
        try {
          onPassComplete({
            startedAt: new Date(startedMs).toISOString(),
            endedAt: new Date(endedMs).toISOString(),
            durationMs: Math.max(0, endedMs - startedMs),
            error: passError ? passError.message : null,
          });
        } catch { /* Ignore snapshot callback errors during shutdown. */ }
      } while (pending && !stopped);
      running = false;
    })();
    return active;
  };
  const interval = timers.setInterval(trigger, 60_000);
  interval?.unref?.();
  trigger();
  return { trigger, setConfig: (next) => { currentConfig = next; trigger(); },
    stop: async () => { stopped = true; timers.clearInterval(interval); await active; } };
}
