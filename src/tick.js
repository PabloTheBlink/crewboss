/** The single scheduler (`crewboss tick`): syncs config tasks, flushes/pulls sync extensions, runs sensors, and spawns detached due work. */
import path from 'node:path';

import { acquireLock, isLockHeld } from './lock.js';
import { isBriefDue } from './prompts.js';
import {
  deliverMessages, isTaskDue, spawnMemberRun, spawnTaskRun, spawnTeamRun, syncConfigTasks,
} from './recurring.js';
import { openStore } from './store.js';
import { flushOutbox, pullSync } from './sync/index.js';
import { runWatch } from './watches.js';

const MINUTES = 60_000;

export async function tick(config, options = {}) {
  const db = options.store ?? openStore(config.root);
  const release = acquireLock(path.join(config.logsDir, 'tick.lock'), options.lock ?? {});
  const stderr = options.stderr ?? process.stderr;
  try {
    if (!release) return 0;
    const now = new Date((options.clock ?? Date.now)());
    const nowIso = now.toISOString();

    db.reapOrphanRounds(config.logsDir, options.lock ?? {});
    syncConfigTasks(db, config, now);
    await deliverMessages(config, db, options);

    // Sync extensions: retry/deliver pending pushes and pull external changes (never blocks tick).
    const syncOpts = {
      now: () => now,
      stderr,
      extensions: options.syncExtensions ?? null,
      spawn: options.syncSpawn,
      kill: options.syncKill,
    };
    await flushOutbox(config, db, syncOpts);
    await pullSync(config, db, syncOpts);

    // 1. Sensors (watches) run cheap read-only checks first so changes can wake teams in this tick.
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

    // 2. Spawn detached due recurring tasks, each guarded by its own lock.
    for (const task of db.listTasks({ recurring: true, status: 'open', includeRetired: false })) {
      if (!isTaskDue(task, now)) continue;
      if (isLockHeld(path.join(config.logsDir, 'tasks', `${task.id}.lock`), options.lock ?? {})) continue;
      try {
        if (options.spawnTask) options.spawnTask(config, task.id, false);
        else spawnTaskRun(config, task.id, { spawn: options.spawn, env: options.env });
      } catch (err) {
        stderr.write(`task ${task.id}: spawn warning: ${err.message}\n`);
      }
    }

    // 3. Spawn detached due member shifts, each guarded by its own lock.
    const workIntervalMinutes = config.policy?.memberWorkIntervalMinutes ?? 60;
    for (const member of db.listDueMembers({ now: nowIso, workIntervalMinutes })) {
      if (isLockHeld(path.join(config.logsDir, 'members', `${member.id}.lock`), options.lock ?? {})) continue;
      try {
        if (options.spawnMember) options.spawnMember(config, member.name, false);
        else spawnMemberRun(config, member.name, { spawn: options.spawn, env: options.env });
      } catch (err) {
        stderr.write(`member ${member.name}: spawn warning: ${err.message}\n`);
      }
    }

    // 4. Spawn detached due team rounds (including daily briefs), each guarded by its own lock.
    const dueTeams = new Map();
    for (const team of db.listDueTeams(nowIso)) dueTeams.set(team.id, team);
    for (const team of db.listTeams()) {
      if (!isBriefDue(team, now) || dueTeams.has(team.id)) continue;
      const lastRun = db.listRuns({ kind: 'team', teamId: team.id, limit: 1 })[0];
      if (lastRun && (lastRun.status === 'error' || lastRun.status === 'skipped')
        && now.getTime() - Date.parse(lastRun.started_at) < 60 * MINUTES) continue;
      dueTeams.set(team.id, team);
    }
    for (const team of dueTeams.values()) {
      if (isLockHeld(path.join(config.logsDir, 'teams', `${team.id}.lock`), options.lock ?? {})) continue;
      try {
        if (options.spawnTeam) options.spawnTeam(config, team.id, false);
        else spawnTeamRun(config, team.id, { spawn: options.spawn, env: options.env });
      } catch (err) {
        stderr.write(`team ${team.id}: spawn warning: ${err.message}\n`);
      }
    }

    return 0;
  } finally {
    release?.();
    if (!options.store) db.close();
  }
}
