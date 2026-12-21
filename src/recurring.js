/** Recurring tasks, teams, and members: validation, due rules, config sync, views, messaging, and spawners. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { MEMBER_NAME_RE } from './config.js';
import { isFile } from './fsutil.js';
import { nextRunAt, onCalendarToLaunchd } from './launchd.js';
import { isLockHeld } from './lock.js';
import { isDurableNote } from './memory.js';
import { loadConfiguredPersona } from './personas.js';
import { ownerFromAddress } from './session.js';
import { isRecurringTask, TASK_STATUSES } from './store.js';
import { BIN_PATH } from './units.js';

export { MEMBER_NAME_RE, TASK_STATUSES };

const MINUTES = 60_000;
/** A round resumes the previous Claude conversation only if that round ended OK less than this long ago. */
export const SESSION_RESUME_WINDOW_MS = 3 * 60 * MINUTES;
/** A conversation older than this (since it was opened) is dropped and a new one starts. */
export const SESSION_MAX_AGE_MS = 24 * 60 * MINUTES;
const SESSION_OK_STATUSES = ['ok', 'issues'];
/** Time limit of one round when the task or team sets no timeout_minutes of its own. */
export const DEFAULT_ROUND_TIMEOUT_MINUTES = 60;
export const MAX_ROUND_TIMEOUT_MINUTES = 24 * 60;
export const MAX_EVERY_MINUTES = 7 * 24 * 60;
export const DEFAULT_DEEP_MAX_PER_HOUR = 4;
export const MAX_DEEP_MAX_PER_HOUR = 100;
const MAX_WAKE_REASON_CHARS = 2000;
const BRIEF_AT_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

function validText(value) { return typeof value === 'string' && value.trim() !== ''; }

// ---- Scheduling & due calculation -------------------------------------------------------

/** Compute the next scheduled run time after `from` for a schedule or every_minutes task, else null. */
export function computeNextCheckAt(task, from = new Date()) {
  if (task.schedule) {
    return nextRunAt(task.schedule, from)?.toISOString() ?? null;
  }
  if (task.every_minutes) {
    return new Date(from.getTime() + task.every_minutes * MINUTES).toISOString();
  }
  return null;
}

/**
 * True if a recurring task is due to run at `now`:
 * - active, with a non-paused member (and non-paused team if in a team), and
 * - has unread incoming messages/wakes, OR
 * - (not awaiting_reply) and:
 *   - schedule: an OnCalendar occurrence passed since last_run_at (or created_at), OR
 *   - every_minutes: interval elapsed since last_run_at (or due immediately if never run), OR
 *   - adaptive: next_check_at <= now.
 */
export function isTaskDue(task, now = new Date()) {
  if (!task || !isRecurringTask(task) || task.status !== 'open') return false;
  if (!task.member_id || task.member_paused_at || task.team_paused_at) return false;
  if (task.has_unread) return true;
  if (task.awaiting_reply) return false;
  const nowMs = now.getTime();
  if (task.schedule) {
    const ref = task.last_run_at ?? task.created_at;
    const due = nextRunAt(task.schedule, new Date(ref));
    return due !== null && due.getTime() <= nowMs;
  }
  if (task.every_minutes) {
    if (!task.last_run_at) {
      return !task.next_check_at || Date.parse(task.next_check_at) <= nowMs;
    }
    return nowMs - Date.parse(task.last_run_at) >= task.every_minutes * MINUTES;
  }
  return task.next_check_at !== null && Date.parse(task.next_check_at) <= nowMs;
}

// ---- Config & mod task sync -------------------------------------------------------------

/**
 * Sync config and activated mod recurring tasks into the store:
 * - creates missing members (with optional role & team)
 * - creates or updates config/mod tasks preserving id, history, session, digest, and CLI pause/resume state
 * - maps any legacy routine runs and routine:<name> memory to the synced task ID
 * - retires config/mod tasks removed from config
 */
export function syncConfigTasks(store, config, now = new Date()) {
  const configured = config?.tasks ?? [];
  const nowIso = now.toISOString();
  const activeNames = new Set(configured.map((t) => t.name));
  const created = [];
  const updated = [];

  for (const cfg of configured) {
    let member = store.getMember(cfg.member);
    if (!member) {
      if (cfg.team) {
        let team = store.getTeam(cfg.team);
        if (!team) {
          if (cfg.member === cfg.team) {
            store.createTeam({ name: cfg.team, lead: cfg.member, lead_role: cfg.role ?? null }, nowIso);
            member = store.getMember(cfg.member);
          } else {
            team = store.createTeam({ name: cfg.team }, nowIso);
            member = store.createMember({ name: cfg.member, team_id: team.id, role: cfg.role ?? null }, nowIso);
          }
        } else {
          member = store.createMember({ name: cfg.member, team_id: team.id, role: cfg.role ?? null }, nowIso);
        }
      } else {
        member = store.createMember({ name: cfg.member, role: cfg.role ?? null }, nowIso);
      }
    }

    const source = cfg.mod ? `mod:${cfg.mod}` : 'config';
    const existing = store.getTask(cfg.name);
    const recurrence = cfg.schedule ? 'schedule' : cfg.every_minutes !== undefined ? 'every_minutes' : 'adaptive';
    const desired = {
      name: cfg.name,
      title: cfg.title ?? cfg.name,
      goal: cfg.goal ?? '',
      member_id: member.id,
      persona: cfg.role ?? null,
      recurrence,
      schedule: cfg.schedule ?? null,
      every_minutes: cfg.every_minutes ?? null,
      collect: cfg.collect ?? null,
      collect_timeout_minutes: cfg.collect_timeout_minutes ?? null,
      prompt_file: cfg.prompt ?? null,
      project: cfg.project ?? null,
      mode: cfg.mode ?? 'read',
      size: cfg.size ?? null,
      tool: cfg.tool ?? null,
      model: cfg.model ?? null,
      effort: cfg.effort ?? null,
      allowed_tools: cfg.allowed_tools ?? [],
      disallowed_tools: cfg.disallowed_tools ?? [],
      approval: cfg.approval ?? [],
      timeout_minutes: cfg.timeout_minutes ?? null,
      deep_size: cfg.deep_size ?? null,
      deep_allow_paid: cfg.deep_allow_paid ?? false,
      deep_max_per_hour: cfg.deep_max_per_hour ?? DEFAULT_DEEP_MAX_PER_HOUR,
      source,
    };

    if (!existing) {
      const nextCheckAt = cfg.schedule ? (nextRunAt(cfg.schedule, now)?.toISOString() ?? null) : nowIso;
      const row = store.createTask({
        ...desired,
        status: cfg.enabled === false ? 'paused' : 'open',
        next_check_at: nextCheckAt,
      }, { now: nowIso });
      store.remapLegacyRoutine(cfg.name, row.id, member.id);
      created.push(row);
    } else {
      const status = cfg.enabled === false
        ? 'paused'
        : existing.status === 'retired'
          ? 'open'
          : existing.status;
      const scheduleChanged = existing.schedule !== desired.schedule || existing.every_minutes !== desired.every_minutes;
      const changes = {
        ...desired,
        status,
        ...(scheduleChanged ? { next_check_at: cfg.schedule ? (nextRunAt(cfg.schedule, now)?.toISOString() ?? null) : nowIso } : {}),
      };
      const row = store.updateTask(existing.id, changes, { now: nowIso });
      store.remapLegacyRoutine(cfg.name, row.id, member.id);
      updated.push(row);
    }
  }

  const retired = store.retireMissingConfigTasks(activeNames, nowIso);
  return { created, updated, retired };
}

// ---- Session & deep planning ------------------------------------------------------------

/**
 * Decide whether this round continues the previous runner conversation.
 * Resume only when the owner has a session opened < maxAgeMs ago, the last round ended healthy
 * < resumeWindowMs ago, and (when `tool` is specified) the last round used the same runner tool.
 */
export function planSession(owner, lastRun, now = new Date(), newId = randomUUID, {
  resumeWindowMs = SESSION_RESUME_WINDOW_MS, maxAgeMs = SESSION_MAX_AGE_MS,
  tool = null, clientSessionId = true,
} = {}) {
  const t = now.getTime();
  const opened = owner.session_started_at ? Date.parse(owner.session_started_at) : NaN;
  const finished = lastRun?.ended_at ? Date.parse(lastRun.ended_at) : NaN;
  const sameTool = !tool || !lastRun?.tool || lastRun.tool === tool;
  const resume = Boolean(owner.session_id)
    && sameTool
    && Number.isFinite(opened) && t - opened < maxAgeMs
    && SESSION_OK_STATUSES.includes(lastRun?.status)
    && Number.isFinite(finished) && t - finished < resumeWindowMs;
  return resume
    ? { id: owner.session_id, resume: true, startedAt: owner.session_started_at, ...(tool ? { tool } : {}) }
    : { id: clientSessionId ? newId() : null, resume: false, startedAt: now.toISOString(), ...(tool ? { tool } : {}) };
}

/**
 * Decide whether a recurring task round is deep (when deep_size is set, woken for a reason
 * or first round of the local clock hour, and below deep_max_per_hour in the last 60 minutes).
 */
export function planRound(db, task, { wakeReasons = [], runId = null, now = new Date() } = {}) {
  if (!task.deep_size) return { deep: false, capped: false };
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);
  const wanted = wakeReasons.length > 0 || !db.hasRunSince(task.id, hourStart.toISOString(), runId);
  if (!wanted) return { deep: false, capped: false };
  const max = task.deep_max_per_hour ?? DEFAULT_DEEP_MAX_PER_HOUR;
  const used = db.countDeepRuns(task.id, new Date(now.getTime() - 60 * MINUTES).toISOString());
  return used >= max ? { deep: false, capped: true } : { deep: true, capped: false };
}

// ---- Validation -------------------------------------------------------------------------

export function validateWakeReason(reason) {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string') throw new Error('wake reason must be a string');
  if (reason.length > MAX_WAKE_REASON_CHARS) throw new Error(`wake reason is longer than ${MAX_WAKE_REASON_CHARS} characters`);
  return reason.trim() || null;
}

export const RECURRING_UPDATE_FIELDS = [
  'title', 'goal', 'member', 'schedule', 'every_minutes', 'adaptive',
  'collect', 'collect_timeout_minutes', 'prompt_file', 'persona', 'size', 'mode',
  'project', 'status', 'timeout_minutes', 'deep_size', 'deep_allow_paid', 'deep_max_per_hour',
];
const RECURRING_CLEARABLE_FIELDS = [
  'schedule', 'every_minutes', 'collect', 'collect_timeout_minutes', 'prompt_file',
  'persona', 'size', 'project', 'timeout_minutes', 'deep_size',
];
export const TEAM_UPDATE_FIELDS = ['name', 'goal', 'rules', 'brief_at'];
const TEAM_CLEARABLE_FIELDS = ['goal', 'rules', 'brief_at'];
export const MEMBER_UPDATE_FIELDS = ['name', 'team', 'role', 'lead', 'size', 'mode', 'approval'];
const MEMBER_CLEARABLE_FIELDS = ['team', 'role', 'size', 'mode'];

function validateRecurringField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (key === 'size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('task size must be small, medium or large');
    return value;
  }
  if (key === 'deep_size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('task deep_size must be small, medium or large');
    return value;
  }
  if (key === 'deep_allow_paid' || key === 'adaptive') {
    if (typeof value !== 'boolean') throw new Error(`task ${key} must be true or false`);
    return value;
  }
  if (key === 'deep_max_per_hour') {
    const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 0 || n > MAX_DEEP_MAX_PER_HOUR) {
      throw new Error(`task deep_max_per_hour must be an integer from 0 to ${MAX_DEEP_MAX_PER_HOUR}`);
    }
    return n;
  }
  if (key === 'mode') {
    if (!['read', 'write'].includes(value)) throw new Error('task mode must be read or write');
    return value;
  }
  if (key === 'status') {
    if (!['open', 'paused', 'done'].includes(value)) throw new Error('recurring task status must be open, paused or done');
    return value;
  }
  if (key === 'timeout_minutes' || key === 'collect_timeout_minutes') {
    const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 1 || n > MAX_ROUND_TIMEOUT_MINUTES) {
      throw new Error(`task ${key} must be an integer from 1 to ${MAX_ROUND_TIMEOUT_MINUTES}`);
    }
    return n;
  }
  if (key === 'every_minutes') {
    const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 1 || n > MAX_EVERY_MINUTES) {
      throw new Error(`task every_minutes must be an integer from 1 to ${MAX_EVERY_MINUTES}`);
    }
    return n;
  }
  if (key === 'schedule') {
    if (!validText(value) || /[\r\n]/.test(value)) throw new Error('task schedule must be a single nonempty line');
    try { onCalendarToLaunchd(value); }
    catch (err) { throw new Error(`invalid task schedule: ${err.message}`); }
    return value.trim();
  }
  if (!validText(value)) throw new Error(`task ${key} must not be empty`);
  return value;
}

export function validateRecurringTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('task needs an object');
  if (!validText(input.title)) throw new Error('task title must not be empty');
  if (!validText(input.member)) throw new Error('recurring task requires a member');

  const modes = [
    input.every_minutes !== undefined && input.every_minutes !== null,
    input.schedule !== undefined && input.schedule !== null,
    input.adaptive === true,
  ].filter(Boolean).length;
  if (modes > 1) throw new Error('choose only one of --every, --schedule, or --adaptive');

  const schedule = input.schedule !== undefined && input.schedule !== null
    ? validateRecurringField('schedule', input.schedule) : null;
  const every_minutes = input.every_minutes !== undefined && input.every_minutes !== null
    ? validateRecurringField('every_minutes', input.every_minutes) : null;
  const prompt_file = input.prompt_file !== undefined && input.prompt_file !== null
    ? validateRecurringField('prompt_file', input.prompt_file) : null;
  const goal = input.goal !== undefined && input.goal !== null
    ? validateRecurringField('goal', input.goal)
    : (prompt_file ? '' : input.title.trim());
  const collect = input.collect !== undefined && input.collect !== null
    ? validateRecurringField('collect', input.collect) : null;
  const timeout_minutes = input.timeout_minutes === undefined || input.timeout_minutes === null
    ? null : validateRecurringField('timeout_minutes', input.timeout_minutes);
  const collect_timeout_minutes = input.collect_timeout_minutes === undefined || input.collect_timeout_minutes === null
    ? null : validateRecurringField('collect_timeout_minutes', input.collect_timeout_minutes);
  if (collect_timeout_minutes !== null && collect_timeout_minutes >= (timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES)) {
    throw new Error('task collect_timeout_minutes must be less than timeout_minutes');
  }
  const size = input.size !== undefined && input.size !== null ? validateRecurringField('size', input.size) : null;
  const mode = input.mode !== undefined && input.mode !== null ? validateRecurringField('mode', input.mode) : 'read';
  const persona = input.persona !== undefined && input.persona !== null ? validateRecurringField('persona', input.persona) : null;
  const project = input.project !== undefined && input.project !== null ? validateRecurringField('project', input.project) : null;
  const deep_size = input.deep_size !== undefined && input.deep_size !== null ? validateRecurringField('deep_size', input.deep_size) : null;
  const deep_allow_paid = input.deep_allow_paid !== undefined && input.deep_allow_paid !== null
    ? validateRecurringField('deep_allow_paid', input.deep_allow_paid) : false;
  const deep_max_per_hour = input.deep_max_per_hour !== undefined && input.deep_max_per_hour !== null
    ? validateRecurringField('deep_max_per_hour', input.deep_max_per_hour) : DEFAULT_DEEP_MAX_PER_HOUR;

  return {
    title: input.title.trim(),
    goal,
    member: input.member.trim(),
    recurrence: schedule ? 'schedule' : every_minutes !== null ? 'every_minutes' : 'adaptive',
    schedule,
    every_minutes,
    collect,
    collect_timeout_minutes,
    prompt_file,
    persona,
    size,
    mode,
    project,
    timeout_minutes,
    deep_size,
    deep_allow_paid,
    deep_max_per_hour,
  };
}

export function validateRecurringTaskUpdate(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('task update needs an object');
  const result = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (!RECURRING_UPDATE_FIELDS.includes(key)) throw new Error(`unknown recurring task field: ${key}`);
    result[key] = validateRecurringField(key, value, { nullable: RECURRING_CLEARABLE_FIELDS.includes(key) });
  }
  if (!Object.keys(result).length) throw new Error(`task update needs at least one of ${RECURRING_UPDATE_FIELDS.join(', ')}`);
  const setSchedule = result.schedule !== undefined && result.schedule !== null;
  const setEvery = result.every_minutes !== undefined && result.every_minutes !== null;
  const setAdaptive = result.adaptive === true;
  if ([setSchedule, setEvery, setAdaptive].filter(Boolean).length > 1) {
    throw new Error('choose only one of schedule, every_minutes, or adaptive');
  }
  if (setSchedule) { result.recurrence = 'schedule'; result.every_minutes = null; }
  if (setEvery) { result.recurrence = 'every_minutes'; result.schedule = null; }
  if (setAdaptive) { result.recurrence = 'adaptive'; result.schedule = null; result.every_minutes = null; }
  delete result.adaptive;
  return result;
}

export function validateTaskPersona(config, task) {
  if (!task.persona) return;
  try { loadConfiguredPersona(config, task.persona, { runMode: task.mode }); }
  catch (err) { throw new Error(`task persona '${task.persona}': ${err.message}`); }
}

export function validateTaskPromptFile(config, promptFile) {
  if (!promptFile) return;
  const resolved = path.resolve(config.root, promptFile);
  const inside = path.relative(config.root, resolved);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside) || !isFile(resolved)) {
    throw new Error(`prompt must be an existing file inside ${config.root}`);
  }
}

function validateTeamField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return key === 'rules' || key === 'goal' ? '' : null;
  if (key === 'name') {
    if (!validText(value) || /[\r\n]/.test(value)) throw new Error('team name must be a single nonempty line');
    return value.trim();
  }
  if (key === 'goal') {
    if (typeof value !== 'string') throw new Error('team goal must be a string');
    return value.trim();
  }
  if (key === 'brief_at') {
    if (typeof value !== 'string' || !BRIEF_AT_RE.test(value)) throw new Error('team brief_at must be HH:MM (24-hour local time)');
    return value;
  }
  if (key === 'rules') {
    if (typeof value !== 'string') throw new Error('team rules must be a string');
    return value;
  }
  if (key === 'lead') return validateMemberName(value);
  if (key === 'lead_role') {
    if (!validText(value)) throw new Error('team lead_role must not be empty');
    return value.trim();
  }
  if (!validText(value)) throw new Error(`team ${key} must not be empty`);
  return value;
}

export function validateTeam(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('team needs an object');
  const allowed = new Set([...TEAM_UPDATE_FIELDS, 'lead', 'lead_role']);
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined && !allowed.has(key)) throw new Error(`unknown team field: ${key}`);
  }
  const name = validateTeamField('name', input.name);
  const lead = input.lead !== undefined && input.lead !== null ? validateTeamField('lead', input.lead) : validateMemberName(name);
  return {
    name,
    goal: input.goal !== undefined && input.goal !== null ? validateTeamField('goal', input.goal) : '',
    rules: input.rules !== undefined && input.rules !== null ? validateTeamField('rules', input.rules) : '',
    brief_at: input.brief_at !== undefined && input.brief_at !== null ? validateTeamField('brief_at', input.brief_at) : null,
    lead,
    lead_role: input.lead_role !== undefined && input.lead_role !== null ? validateTeamField('lead_role', input.lead_role) : null,
  };
}

export function validateTeamUpdate(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('team update needs an object');
  const result = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (!TEAM_UPDATE_FIELDS.includes(key)) throw new Error(`unknown team field: ${key}`);
    result[key] = validateTeamField(key, value, { nullable: TEAM_CLEARABLE_FIELDS.includes(key) });
  }
  if (!Object.keys(result).length) throw new Error(`team update needs at least one of ${TEAM_UPDATE_FIELDS.join(', ')}`);
  return result;
}

export function validateMemberName(value) {
  if (typeof value !== 'string') throw new Error('member name must be a string');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80 || !MEMBER_NAME_RE.test(trimmed)) {
    throw new Error('member name must start with a letter or digit and use only letters, digits, spaces, hyphens, or underscores (at most 80 characters)');
  }
  return trimmed;
}

function validateMemberField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (key === 'name') return validateMemberName(value);
  if (key === 'lead') {
    if (typeof value !== 'boolean') throw new Error('member lead must be true or false');
    return value;
  }
  if (key === 'size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('member size must be small, medium or large');
    return value;
  }
  if (key === 'mode') {
    if (!['read', 'write'].includes(value)) throw new Error('member mode must be read or write');
    return value;
  }
  if (key === 'approval') {
    if (!Array.isArray(value) || !value.every((p) => typeof p === 'string' && p.trim())) {
      throw new Error('member approval must be a list of tool/command patterns');
    }
    return value.map((p) => p.trim());
  }
  if (!validText(value)) throw new Error(`member ${key} must not be empty`);
  return value.trim();
}

export function validateMember(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('member needs an object');
  const allowed = new Set(MEMBER_UPDATE_FIELDS);
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined && !allowed.has(key)) throw new Error(`unknown member field: ${key}`);
  }
  return {
    name: validateMemberField('name', input.name),
    team: input.team !== undefined && input.team !== null ? validateMemberField('team', input.team) : null,
    role: input.role !== undefined && input.role !== null ? validateMemberField('role', input.role) : null,
    lead: input.lead !== undefined && input.lead !== null ? validateMemberField('lead', input.lead) : false,
    size: input.size !== undefined && input.size !== null ? validateMemberField('size', input.size) : null,
    mode: input.mode !== undefined && input.mode !== null ? validateMemberField('mode', input.mode) : null,
    approval: input.approval !== undefined && input.approval !== null ? validateMemberField('approval', input.approval) : [],
  };
}

export function validateMemberUpdate(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('member update needs an object');
  const result = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (!MEMBER_UPDATE_FIELDS.includes(key)) throw new Error(`unknown member field: ${key}`);
    result[key] = validateMemberField(key, value, { nullable: MEMBER_CLEARABLE_FIELDS.includes(key) });
  }
  if (!Object.keys(result).length) throw new Error(`member update needs at least one of ${MEMBER_UPDATE_FIELDS.join(', ')}`);
  return result;
}

export function validateMemberRole(config, { role, mode = null }) {
  if (!role) return;
  try { loadConfiguredPersona(config, role, { runMode: mode }); }
  catch (err) { throw new Error(`member role '${role}': ${err.message}`); }
}

export function validateMessage(text) {
  if (!validText(text)) throw new Error('message must not be empty');
  if (text.length > 10_000) throw new Error('message is longer than 10000 characters');
  return text.trim();
}

export function validateMessageAuthor(author) {
  if (author === undefined) return null;
  if (typeof author !== 'string' || !author.trim() || author.trim().length > 80
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(author)) {
    throw new Error('message author must be a non-empty string of at most 80 characters without newlines or control characters');
  }
  return author.trim();
}

export function validateMessageAfter(after) {
  if (after === undefined || after === null) return null;
  if (!/^[1-9][0-9]*$/.test(String(after)) || !Number.isSafeInteger(Number(after))) {
    throw new Error('after must be a positive integer');
  }
  return Number(after);
}

/** Validate the shared CLI, HTTP, and MCP round-feed cursors. */
export function validateRunsFeedOptions({ after = null, limit = null, changedSince = null } = {}) {
  if (after !== null && (!/^(0|[1-9][0-9]*)$/.test(String(after)) || !Number.isSafeInteger(Number(after)))) {
    throw new Error('after must be a non-negative integer');
  }
  if (limit !== null && (!/^[1-9][0-9]*$/.test(String(limit)) || !Number.isSafeInteger(Number(limit)) || Number(limit) > 500)) {
    throw new Error('limit must be from 1 to 500');
  }
  if (changedSince !== null) {
    const match = typeof changedSince === 'string'
      ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i.exec(changedSince) : null;
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 12 || Number(match[3]) < 1
      || Number(match[3]) > new Date(Date.UTC(Number(match[1]), Number(match[2]), 0)).getUTCDate()
      || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59
      || (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59))
      || !Number.isFinite(Date.parse(changedSince))) throw new Error('changed-since must be an ISO datetime with timezone');
  }
  return {
    after: after === null ? null : Number(after),
    limit: limit === null ? 100 : Number(limit),
    changedSince: changedSince === null ? null : new Date(changedSince).toISOString(),
  };
}

// ---- Resolvers & views ------------------------------------------------------------------

export function resolveTeam(db, ref) {
  const team = db.getTeam(ref);
  if (!team) throw new Error(`team not found: ${ref}`);
  return team;
}

export function resolveMember(db, ref) {
  const member = db.getMember(ref);
  if (!member) throw new Error(`member not found: ${ref}`);
  return member;
}

export function resolveTask(db, idOrName) {
  const task = db.getTask(idOrName);
  if (!task) throw new Error(`task not found: ${idOrName}`);
  return task;
}

export function memberView(db, idOrName) {
  const member = db.getMember(idOrName);
  if (!member) return null;
  const tasks = db.listTasks({ recurring: true, status: 'all', memberId: member.id, includeRetired: false });
  const runs = db.listRuns({ memberId: member.id, limit: 5 });
  const messages = db.listMessages('member', member.id, { limit: 10, conversationOnly: true });
  const proposals = db.listRoleProposals({ memberId: member.id, status: 'pending' });
  return { ...member, tasks, runs, messages, proposals };
}

export function taskView(db, idOrName, { logsDir = null } = {}) {
  const task = db.getTask(idOrName);
  if (!task) return null;
  if (isRecurringTask(task)) {
    return {
      ...task,
      running: logsDir ? isLockHeld(path.join(logsDir, 'tasks', `${task.id}.lock`)) : false,
      runs: db.listRuns({ kind: 'task', taskId: task.id, limit: 5 }),
      messages: db.listMessages('task', task.id, { limit: 5, conversationOnly: true }),
      comments: db.comments(task.id),
    };
  }
  return {
    ...task,
    comments: db.comments(task.id),
    refs: db.getTaskRefs(task.id),
  };
}

export function teamView(db, idOrName) {
  const team = db.getTeam(idOrName);
  if (!team) return null;
  const rawMembers = db.listMembers({ teamId: team.id });
  const latestMemberRuns = db.listLatestRunsByMember(rawMembers.map((m) => m.id));
  const proposals = db.listRoleProposals({ teamId: team.id, status: 'pending' });
  const members = rawMembers.map((m) => ({ ...m, last_run: latestMemberRuns.get(m.id) ?? null }));
  const rawTasks = db.listTasks({ recurring: true, status: 'all', teamId: team.id, includeRetired: false });
  const ids = rawTasks.map((t) => t.id);
  const latestRuns = db.listLatestRunsByTask(ids);
  const waitingQuestions = db.listWaitingTaskQuestions(ids);
  const tasks = rawTasks.map((t) => ({
    ...t,
    last_run: latestRuns.get(t.id) ?? null,
    waiting_question: t.awaiting_reply ? (waitingQuestions.get(t.id) ?? null) : null,
  }));
  const messages = db.listMessages('team', team.id, { limit: 10, conversationOnly: true });
  return { ...team, members, tasks, messages, watches: db.listWatches({ teamId: team.id }), proposals, usage: db.teamUsage(team.id) };
}

/**
 * Full team conversation header snapshot: goal, metric (latest vs previous),
 * members' completed work today, pending questions, pending role proposals,
 * pause state, and currently running rounds and agents for the team.
 */
export function teamOverview(db, config, idOrName, { now = new Date() } = {}) {
  const team = db.getTeam(idOrName);
  if (!team) return null;

  const refDate = now instanceof Date ? now : new Date(now);
  const midnight = new Date(refDate);
  midnight.setHours(0, 0, 0, 0);
  const midnightMs = midnight.getTime();
  const midnightIso = midnight.toISOString();

  const rawMembers = db.listMembers({ teamId: team.id });
  const memberIds = rawMembers.map((m) => m.id);
  const memberIdSet = new Set(memberIds);

  const rawTasks = db.listTasks({ recurring: true, status: 'all', teamId: team.id, includeRetired: false });
  const taskIds = rawTasks.map((t) => t.id);
  const taskIdSet = new Set(taskIds);

  const watches = db.listWatches({ teamId: team.id });
  const metricWatch = watches.find((w) => w.metric) ?? null;
  const metric = metricWatch ? {
    id: metricWatch.id,
    name: metricWatch.name,
    latest: metricWatch.last_output ?? null,
    previous: metricWatch.previous_output ?? null,
    last_change_at: metricWatch.last_change_at ?? null,
    last_error: metricWatch.last_error ?? null,
  } : null;

  const todayFeed = db.listRunsFeed({ teamId: team.id, changedSince: midnightIso, limit: 500 })
    .filter((run) => run.ended_at && Date.parse(run.ended_at) >= midnightMs);
  const recentMemberRuns = db.listRunsByMemberBatch(memberIds, { limitPerMember: 20 });
  const recentTeamRuns = db.listRuns({ kind: 'team', teamId: team.id, limit: 20 })
    .filter((run) => run.ended_at);

  const members = rawMembers.map((m) => {
    const today = todayFeed
      .filter((run) => (m.lead ? (run.kind === 'team' || run.member?.id === m.id) : (run.kind !== 'team' && run.member?.id === m.id)))
      .map((run) => ({
        id: run.id,
        kind: run.kind,
        status: run.status,
        summary: run.summary || '',
        task: run.task?.title ?? null,
        ended_at: run.ended_at,
      }));
    if (!m.lead) {
      return { id: m.id, name: m.name, role: m.role, lead: false, paused_at: m.paused_at, today };
    }
    const combinedMap = new Map();
    for (const run of [...recentTeamRuns, ...(recentMemberRuns.get(m.id) ?? []), ...todayFeed.filter((r) => r.kind === 'team' || r.member?.id === m.id)]) {
      combinedMap.set(run.id, run);
    }
    const combined = [...combinedMap.values()]
      .sort((a, b) => Date.parse(a.ended_at || a.started_at) - Date.parse(b.ended_at || b.started_at));
    const last = combined.at(-1) ?? null;
    const lastSuccessful = [...combined].reverse().find((r) => r.status === 'ok' || r.status === 'issues') ?? null;
    const latestFailedAt = last && !['ok', 'issues', 'running', 'skipped'].includes(last.status)
      ? (last.ended_at || last.started_at)
      : null;
    return {
      id: m.id,
      name: m.name,
      role: m.role,
      lead: true,
      paused_at: m.paused_at,
      today,
      last_successful: lastSuccessful
        ? { id: lastSuccessful.id, status: lastSuccessful.status, summary: lastSuccessful.summary || '', ended_at: lastSuccessful.ended_at }
        : null,
      latest_failed_at: latestFailedAt,
    };
  });

  const recentMessages = db.listMessages('team', team.id, { limit: 50, conversationOnly: true });
  const lastInboundId = Math.max(0, ...recentMessages.filter((m) => m.direction === 'in').map((m) => m.id));
  const waitingQuestions = db.listWaitingTaskQuestions(taskIds);
  const questions = [
    ...recentMessages
      .filter((m) => m.direction === 'out' && m.kind === 'question' && m.id > lastInboundId)
      .map((m) => ({ id: m.id, source: 'team', task_id: null, task: null, text: m.text, at: m.at })),
    ...rawTasks
      .filter((t) => t.awaiting_reply && waitingQuestions.has(t.id))
      .map((t) => {
        const q = waitingQuestions.get(t.id);
        return { id: q.id, source: 'task', task_id: t.id, task: t.title, text: q.text, at: q.at };
      }),
  ];

  const proposals = db.listRoleProposals({ teamId: team.id, status: 'pending' });

  const belongsToTeam = (run) => {
    if (run.team_id === team.id) return true;
    if (run.member_id && memberIdSet.has(run.member_id)) return true;
    if (run.task_id && taskIdSet.has(run.task_id)) return true;
    const owner = ownerFromAddress(run.notify);
    if (!owner) return false;
    if (owner.kind === 'team' && owner.id === team.id) return true;
    if (owner.kind === 'member' && memberIdSet.has(owner.id)) return true;
    if (owner.kind === 'task' && taskIdSet.has(owner.id)) return true;
    return false;
  };
  const activeRuns = db.listRunningRounds().filter(belongsToTeam);
  const rounds = activeRuns.filter((r) => r.kind !== 'agent');
  const agents = activeRuns.filter((r) => r.kind === 'agent');

  const coord = config?.policy?.coordinatorTeam ?? null;
  const isCoordinator = Boolean(coord && (
    coord.toLowerCase() === team.name.toLowerCase()
    || coord.toLowerCase() === team.id.toLowerCase()
  ));

  const lastMsg = recentMessages.at(-1) ?? null;
  const lastMessage = lastMsg
    ? { id: lastMsg.id, at: lastMsg.at, direction: lastMsg.direction, kind: lastMsg.kind, origin: lastMsg.origin, author: lastMsg.author, text: lastMsg.text }
    : null;
  const activityDates = [lastMessage?.at, team.status_at, team.updated_at].filter(Boolean);
  activityDates.sort((a, b) => Date.parse(b) - Date.parse(a));

  return {
    id: team.id,
    name: team.name,
    goal: team.goal,
    paused: Boolean(team.paused_at),
    paused_at: team.paused_at ?? null,
    status: team.status ?? null,
    status_at: team.status_at ?? null,
    is_coordinator: isCoordinator,
    metric,
    members,
    questions,
    proposals,
    working: {
      count: rounds.length + agents.length,
      rounds,
      agents,
    },
    last_message: lastMessage,
    last_activity_at: activityDates[0] ?? null,
    usage_today: db.teamUsage(team.id, { since: midnightIso }),
  };
}

// ---- Detached spawners ------------------------------------------------------------------

export function spawnTaskRun(config, taskId, { dryRun = false, spawn = nodeSpawn, env = process.env } = {}) {
  const args = [BIN_PATH, '--config', config.path, 'task', 'run', taskId, ...(dryRun ? ['--dry-run'] : [])];
  const child = spawn(process.execPath, args, { cwd: config.root, stdio: 'ignore', detached: true, env });
  child.on?.('error', () => {});
  child.unref?.();
  return child.pid ?? null;
}

export function spawnTeamRun(config, teamId, { dryRun = false, spawn = nodeSpawn, env = process.env } = {}) {
  const args = [BIN_PATH, '--config', config.path, 'team', 'run', teamId, ...(dryRun ? ['--dry-run'] : [])];
  const child = spawn(process.execPath, args, { cwd: config.root, stdio: 'ignore', detached: true, env });
  child.on?.('error', () => {});
  child.unref?.();
  return child.pid ?? null;
}

export function spawnMemberRun(config, memberRef, { dryRun = false, spawn = nodeSpawn, env = process.env } = {}) {
  const args = [BIN_PATH, '--config', config.path, 'member', 'run', memberRef, ...(dryRun ? ['--dry-run'] : [])];
  const child = spawn(process.execPath, args, { cwd: config.root, stdio: 'ignore', detached: true, env });
  child.on?.('error', () => {});
  child.unref?.();
  return child.pid ?? null;
}

// ---- Messaging -------------------------------------------------------------------------

/** A user message starting with RULE:/PREFERENCE:/APPROVED:/DENIED: is also stored right away as a durable note, so it is always injected even before the agent's next round. */
function captureRuleFromMessage(db, scope, text) {
  return isDurableNote(text) ? db.addMemory({ scope, text, author: 'user' }) : null;
}

export function sayToTask(config, db, taskId, text, { now = new Date().toISOString(), author = undefined, env = process.env } = {}) {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`task not found: ${taskId}`);
  if (!isRecurringTask(task)) throw new Error(`task ${task.id} is not a recurring task`);
  const validated = validateMessage(text);
  const saved = captureRuleFromMessage(db, task.member_id ? `member:${task.member_id}` : `task:${task.id}`, validated);
  const deliver = () => db.deliver('task', task.id, {
    direction: 'in', kind: 'message', text: validated, author: validateMessageAuthor(author),
    origin: env.CREWBOSS_RUN_ID ? 'agent' : 'user', at: now,
  });
  return saved?.then ? saved.then(deliver) : deliver();
}

export function sayToMember(config, db, memberIdOrName, text, { now = new Date().toISOString(), author = undefined, env = process.env } = {}) {
  const member = db.getMember(memberIdOrName);
  if (!member) throw new Error(`member not found: ${memberIdOrName}`);
  const validated = validateMessage(text);
  const team = member.lead && member.team_id ? db.getTeam(member.team_id) : null;
  const ownerKind = team ? 'team' : 'member';
  const ownerId = team?.id ?? member.id;
  const saved = captureRuleFromMessage(db, team ? `team:${team.id}` : `member:${member.id}`, validated);
  const deliver = () => db.deliver(ownerKind, ownerId, {
    direction: 'in', kind: 'message', text: validated, author: validateMessageAuthor(author),
    origin: env.CREWBOSS_RUN_ID ? 'agent' : 'user', at: now,
  });
  return saved?.then ? saved.then(deliver) : deliver();
}

export function sayToTeam(config, db, teamId, text, {
  now = new Date().toISOString(), author = undefined, spawn = nodeSpawn, spawnTeam = undefined, env = process.env, lock = {},
} = {}) {
  const team = db.getTeam(teamId);
  if (!team) throw new Error(`team not found: ${teamId}`);
  const validated = validateMessage(text);
  const saved = captureRuleFromMessage(db, `team:${team.id}`, validated);
  const deliver = () => {
    const message = db.deliver('team', team.id, {
      direction: 'in', kind: 'message', text: validated, author: validateMessageAuthor(author),
      origin: env.CREWBOSS_RUN_ID ? 'agent' : 'user', at: now,
    });
    if (!team.paused_at && !isLockHeld(path.join(config.logsDir, 'teams', `${team.id}.lock`), lock)) {
      if (spawnTeam) spawnTeam(config, team.id, false);
      else spawnTeamRun(config, team.id, { spawn, env });
    }
    return message;
  };
  return saved?.then ? saved.then(deliver) : deliver();
}
