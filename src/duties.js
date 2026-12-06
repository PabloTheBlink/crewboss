/** Ongoing duties and teams carried forward through scoped memory, one mailbox, and run history. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel } from './candidates.js';
import { detectLanguage } from './events.js';
import { isDir, writeJson } from './fsutil.js';
import { acquireLock, isLockHeld } from './lock.js';
import { memorySection } from './memory.js';
import { describeConfiguredPersonas, loadConfiguredPersona } from './personas.js';
import { runPlugin } from './plugin.js';
import { makeQuotaChecker } from './quota.js';
import { parseReport } from './report-parser.js';
import {
  assertRoundCommunication, beginRound, finishRound, launchRound, selectRoundCandidates, writeRoundPrompt,
} from './round.js';
import { agentMarkdown, formatOpenTasks, publishRoutineReport } from './routines.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';
import { makeTracker } from './trackers/index.js';
import { BIN_PATH } from './units.js';
import { runWatch } from './watches.js';

export const DUTY_STATUSES = ['active', 'paused', 'done'];
const MINUTES = 60_000;
/** A round resumes the previous Claude conversation only if that round ended OK less than this long ago. */
export const SESSION_RESUME_WINDOW_MS = 3 * 60 * MINUTES;
/** A conversation older than this (since it was opened) is dropped and a new one starts. */
export const SESSION_MAX_AGE_MS = 24 * 60 * MINUTES;
/** Statuses of a finished round that count as healthy (issues = it worked and found problems). */
const SESSION_OK_STATUSES = ['ok', 'issues'];
/** Time limit of one round when the duty or team sets no timeout_minutes of its own. */
export const DEFAULT_ROUND_TIMEOUT_MINUTES = 60;
export const MAX_ROUND_TIMEOUT_MINUTES = 24 * 60;
const MAX_WAKE_REASON_CHARS = 2000;
const RECENT_MESSAGE_LIMIT = 10;
const CONVERSATION_BYTES = 4096;
const TRUNCATED = ' [truncated]';
const BRIEF_AT_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const FRAME_TOP = `# Ongoing duty

You own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes.
After every run in which you did something or learned something new, send ONE short message with what you did, what you found (with numbers when you have them), and what you will do next. Stay silent only when nothing happened. The user's stated preferences about how often or how much to report override this; record them in memory with a note starting PREFERENCE: and follow them.`;
const RESPONSIBILITY_NOTE = `Your messages go to your team, not directly to the user. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings. Use question when you need the user's answer.`;
const MESSAGE_STYLE = `# How to write messages

Write like a person in a chat: use 1–2 short sentences per message, put the most important thing first, and use plain text (no headings, bold, bullet lists, file paths, or commit IDs unless the user asks). Each message: at most 200 characters, 1–2 sentences, no lists, at most one number unless the user asked for numbers. Details only when asked. Send one message per turn unless the user asked several things. If there is more detail, offer it in one sentence and give it only when asked. Honor the user's PREFERENCE notes about what to report within this length rule. Put the detailed account in summary, actions, and findings (stored and shown in the activity view), not in messages.`;
const FRAME_APPROVAL = `Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory with a note starting APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.
End your answer with ONE fenced \`\`\`json block containing:
{"summary":"...","actions":["..."],"digest":"rolling conversation summary","next_check_in_minutes":180,"status":"active","memory":["durable lesson or preference"],"messages":["optional message"],"question":"optional question","findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}
Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.
Use status done only when the goal is complete. Choose the shortest interval in which you can make useful progress (keep working on the next actions instead of waiting for new metrics); use long waits only when you are blocked on something that changes slowly.
Actions, memory, findings, messages, and question are optional. Omit them when empty or when there is nothing to send or ask.
`;

function teamFrame(team, lead = null) {
  const leadName = lead?.name ?? team.name;
  const parts = [
    `# Team: ${team.name}`,
    `You are ${leadName}, lead of team ${team.name}. You own ongoing responsibilities and talk directly to the user in natural language.`,
  ];
  if (team.goal?.trim()) {
    parts.push(`Your team's goal: ${team.goal.trim()}`);
  }
  if (team.rules?.trim()) {
    parts.push(`# Rules\n\n${team.rules.trim()}\n\nAlways follow these rules above any general guidance below.`);
  }
  parts.push([
    MESSAGE_STYLE,
    'Answer every unread user message now; always send at least one item in messages back when replying to the user.',
    'You are the single voice for your responsibilities. Relay every concrete result to the user in ONE short sentence: something published or shipped, a metric that moved, money, a blocker, or a decision needed. Merge several updates into one message. Stay silent only in rounds with no result. Send at most one proactive (unprompted) message per team round.',
    'Decide what to do: answer from what you know, take on a new ongoing responsibility, change/pause/stop one, hand work to a team member, launch an agent, manage tasks, or remember a preference.',
    'You can manage your team, responsibilities, and tools with the crewboss CLI available on PATH (CREWBOSS_CONFIG is already set):',
    `- crewboss duty add "<goal>" --member "${leadName}" [--mode read|write] [--title "..."] [--persona P] [--size S] [--project P] [--assignee A]`,
    `- crewboss duty list --member "${leadName}"`,
    `- crewboss member say <name> "<text>"`,
    `- crewboss watch add --team ${team.id} --name "Signal" --every 15 "read-only command"`,
    `- crewboss watch list --team ${team.id} | crewboss watch show|pause|resume|rm <id>`,
    'Create watches yourself for signals that matter to the user’s goals: sales, signups, traffic, errors, new comments, deadlines. Use read-only commands that print a short stable summary; omit timestamps that change on every run. Remove noisy watches.',
    'On every round, check dates and deadlines in your responsibilities’ goals, memory and conversation. If anything is due within about 48 hours, act now or ask for approval now instead of waiting.',
    '- crewboss duty show|update|pause|resume|rm <id>',
    '- crewboss duty say <id> "<text>"',
    '- crewboss agent <persona> "<task>" | crewboss agent --member <name> "<task>"',
    '- crewboss task list|show|add|update|done|comment ...',
    `- crewboss memory add "<text>" --scope team:${team.id} | crewboss memory list|search|rm ...`,
    'Record user preferences in memory starting with PREFERENCE:.',
    "Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory starting with APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.",
    'Set next_check_in_minutes for your next useful check (15 minutes to 7 days); if you omit it or use null, your next team round is in 180 minutes.',
    'In read mode, only investigate and propose actions; do not make changes.',
    'End your answer with ONE fenced ```json block containing:',
    '{"summary":"...","actions":["..."],"digest":"rolling conversation summary","messages":["reply to the user"],"question":"optional question","memory":["PREFERENCE: ..."],"next_check_in_minutes":null,"status":"active"}',
    "Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.",
    'next_check_in_minutes is optional for the team conversation (omit or null for a 180-minute heartbeat; otherwise 15 minutes to 7 days). actions, digest, memory, question, and findings are optional.',
  ].join('\n'));
  parts.push(`# Watches\n\n${team.watches?.length ? team.watches.map((w) => `- ${w.name} (${w.id}): every ${w.every_minutes} min, last change ${w.last_change_at ?? 'never'}, last error ${w.last_error ?? 'none'} [${w.status}]`).join('\n') : 'None.'}`);
  return parts.join('\n\n');
}

function formatTeamMembers(members) {
  if (!members.length) return '# Team members\n\nNone.';
  const lines = ['# Team members', ''];
  for (const m of members) {
    const tags = [
      ...(m.lead ? ['lead'] : []),
      `role: ${m.role ?? 'none'}`,
      m.paused_at ? 'paused' : 'active',
    ];
    const tasks = m.open_tasks?.length
      ? `${m.open_tasks.length} (${m.open_tasks.map((t) => `#${t.id} "${t.title}"`).join(', ')})`
      : 'none';
    const last = m.last_run
      ? `${m.last_run.started_at} [${m.last_run.status}] ${m.last_run.summary || '(no summary)'}`
      : 'no runs yet';
    lines.push(`- ${m.name} [${tags.join(', ')}] open tasks: ${tasks}; last run: ${last}`);
  }
  lines.push('', 'Hand work to a member by assigning a task (`crewboss task add --project <project> --assignee <name> ...`) or messaging them (`crewboss member say <name> "<text>"`).');
  return lines.join('\n');
}

function memberFrame(member, team = null, lead = null) {
  const parts = [`# Member: ${member.name}`];
  if (team && member.lead) {
    parts.push(`You are ${member.name}, lead of team ${team.name}. Read your inbox and assigned open tasks, take action, and report back.`);
  } else if (team) {
    parts.push(`You are ${member.name}, a member of team ${team.name}${lead ? ` (lead: ${lead.name})` : ''}. Read your inbox and assigned open tasks, take action, and report back.`);
  } else {
    parts.push(`You are ${member.name}. Read your inbox and assigned open tasks, take action, and report back.`);
  }
  if (team?.goal?.trim()) {
    parts.push(`Your team's goal: ${team.goal.trim()}`);
  }
  if (team?.rules?.trim()) {
    parts.push(`# Rules\n\n${team.rules.trim()}\n\nAlways follow these rules above any general guidance below.`);
  }
  const deliveryNote = team && !member.lead
    ? `Your messages go to your team lead (${lead?.name ?? team.name}) as updates, not directly to the user. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings. Use question when you need an answer.`
    : team && member.lead
      ? `Your messages go to the user in team ${team.name}'s conversation thread. Keep them concise and plain text.`
      : 'Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings.';
  parts.push([
    MESSAGE_STYLE,
    deliveryNote,
    'You can manage your assigned tasks and memory with the crewboss CLI available on PATH (CREWBOSS_CONFIG is already set):',
    '- crewboss task list|show|add|update|done|comment ...',
    `- crewboss memory add "<text>" --scope member:${member.id} | crewboss memory list|search|rm ...`,
    'In read mode, only investigate and propose actions; do not make changes.',
    "Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for an answer. Record granted permission in memory starting with APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.",
    'End your answer with ONE fenced ```json block containing:',
    '{"summary":"...","actions":["..."],"messages":["optional message"],"question":"optional question","memory":["durable lesson or preference"],"findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}',
    'Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. actions, messages, question, memory, and findings are optional.',
  ].join('\n'));
  return parts.join('\n\n');
}

function formatMemberOpenTasks(tasks) {
  if (!tasks.length) return '# Open tasks\n\nNone.';
  const lines = ['# Open tasks', ''];
  for (const t of tasks) {
    const meta = [t.status, t.priority, t.project ? `project: ${t.project}` : null].filter(Boolean).join(', ');
    const due = t.due ? ` (due ${t.due})` : '';
    const notes = t.notes?.trim() ? `: ${clipChars(t.notes.replace(/\s+/g, ' ').trim(), 200)}` : '';
    lines.push(`- #${t.id} [${meta}] ${t.title}${due}${notes}`);
  }
  return lines.join('\n');
}

function agentsSection(config) {
  const agents = describeConfiguredPersonas(config).filter((p) => !p.error).slice(0, 20);
  if (!agents.length) return null;
  const lines = agents.map((p) => {
    const description = p.description.replace(/^[#\s]+/, '');
    const short = description.length > 100 ? `${description.slice(0, 99).trimEnd()}…` : description;
    return `- ${p.name}: ${short}`;
  });
  return `# Agents\n\n${lines.join('\n')}\n\nWhen a task matches an agent's speciality (code, design, content, etc.), launch it with \`crewboss agent <name> "<task with all context it needs>"\` instead of doing the work yourself; tell the user in one short message and check the result in a later round. Do the work yourself only when it is quick or no agent fits.`;
}

function formatTeamResponsibilities(responsibilities) {
  if (!responsibilities.length) return '# Responsibilities\n\nNone.';
  const lines = ['# Responsibilities', ''];
  for (const r of responsibilities) {
    const state = r.awaiting_reply ? 'waiting for reply' : r.status;
    const next = r.next_check_at ?? 'none';
    const last = r.last_run ? `${r.last_run.started_at} [${r.last_run.status}] ${r.last_run.summary || '(no summary)'}` : 'no runs yet';
    lines.push(`- ${r.id} "${r.title}" [${state}, mode: ${r.mode}] next_check: ${next}; last run: ${last}`);
    if (r.recent_runs?.length > 1) {
      for (const run of r.recent_runs.slice(1)) {
        lines.push(`  - earlier run ${run.started_at} [${run.status}]: ${run.summary || '(no summary)'}`);
      }
    }
    if (r.waiting_question) lines.push(`  - waiting question: ${r.waiting_question.text}`);
  }
  return lines.join('\n');
}

export function localDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function localTimeHHMM(date = new Date()) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function isBriefDue(team, now = new Date()) {
  if (!team?.brief_at || team.paused_at) return false;
  const today = localDateString(now);
  if (team.last_brief_on && team.last_brief_on >= today) return false;
  return localTimeHHMM(now) >= team.brief_at;
}

function nowDate(clock) { return new Date(clock()); }
function validText(value) { return typeof value === 'string' && value.trim() !== ''; }

function clipUtf8(value, bytes) {
  if (Buffer.byteLength(value) <= bytes) return value;
  const limit = Math.max(0, bytes - Buffer.byteLength(TRUNCATED));
  let result = '';
  for (const char of value) {
    if (Buffer.byteLength(result + char) > limit) break;
    result += char;
  }
  return result + TRUNCATED;
}

function clipChars(value, maxChars) {
  const chars = Array.from(value ?? '');
  return chars.length <= maxChars ? value : `${chars.slice(0, maxChars - TRUNCATED.length).join('')}${TRUNCATED}`;
}

function conversationLines(messages, unread, speaker = 'Duty', digest = '') {
  const headingBytes = Buffer.byteLength(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n\nUnread user messages (newest last):\n`);
  const budget = Math.max(0, CONVERSATION_BYTES - headingBytes);
  const recent = messages.slice(-RECENT_MESSAGE_LIMIT).map((m) =>
    clipUtf8(`- #${m.id} ${m.at} ${m.direction === 'in' ? (m.author ?? 'User') : speaker} (${m.kind}): ${m.text}`, budget));
  const freshPrefixes = unread.map((m) => `- #${m.id} ${m.author ? `${m.author}: ` : ''}`);
  const fresh = unread.map((m, i) => clipUtf8(`${freshPrefixes[i]}${m.text}`, budget));
  const size = () => Buffer.byteLength(`${recent.join('\n')}\n${fresh.join('\n')}`);
  while (size() > budget && recent.length > 1) recent.shift();
  if (size() > budget && recent.length) {
    recent[0] = clipUtf8(recent[0], Math.max(40, budget - Buffer.byteLength(fresh.join('\n')) - 1));
    if (size() > budget) recent.shift();
  }
  // Every unread message remains present, even when its text needs shortening.
  while (size() > budget && fresh.length) {
    const index = fresh.reduce((best, line, i) => Buffer.byteLength(line) > Buffer.byteLength(fresh[best]) ? i : best, 0);
    const current = fresh[index];
    const marker = current.endsWith(TRUNCATED) ? '' : TRUNCATED;
    const prefix = freshPrefixes[index];
    const minimum = Buffer.byteLength(prefix + TRUNCATED);
    if (Buffer.byteLength(current) <= minimum) break;
    fresh[index] = clipUtf8(marker ? current : current.slice(0, -TRUNCATED.length),
      Math.max(minimum, Math.floor(Buffer.byteLength(current) / 2)));
  }
  return { recent: recent.join('\n'), fresh: fresh.join('\n') };
}

/**
 * Decide whether this round continues the previous Claude conversation. `lastRun` is the latest
 * finished round before this one. Resume only when the owner has a session opened < 24 h ago and
 * the last round ended healthy < 3 h ago; otherwise open a new session (id chosen here).
 */
export function planSession(owner, lastRun, now = new Date(), newId = randomUUID) {
  const t = now.getTime();
  const opened = owner.session_started_at ? Date.parse(owner.session_started_at) : NaN;
  const finished = lastRun?.ended_at ? Date.parse(lastRun.ended_at) : NaN;
  const resume = Boolean(owner.session_id)
    && Number.isFinite(opened) && t - opened < SESSION_MAX_AGE_MS
    && SESSION_OK_STATUSES.includes(lastRun?.status)
    && Number.isFinite(finished) && t - finished < SESSION_RESUME_WINDOW_MS;
  return resume
    ? { id: owner.session_id, resume: true, startedAt: owner.session_started_at }
    : { id: newId(), resume: false, startedAt: now.toISOString() };
}

export function formatWakeReasons(reasons) {
  if (!reasons?.length) return '';
  if (reasons.length === 1) return `Te han despertado antes de tiempo: ${reasons[0]}`;
  return `Te han despertado antes de tiempo (${reasons.length} avisos):\n${reasons.map((r) => `- ${r}`).join('\n')}`;
}

export function validateWakeReason(reason) {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string') throw new Error('wake reason must be a string');
  if (reason.length > MAX_WAKE_REASON_CHARS) throw new Error(`wake reason is longer than ${MAX_WAKE_REASON_CHARS} characters`);
  return reason.trim() || null;
}

export const DUTY_UPDATE_FIELDS = ['title', 'goal', 'persona', 'size', 'mode', 'project', 'assignee', 'member', 'timeout_minutes',
  'deep_size', 'deep_allow_paid', 'deep_max_per_hour'];
const DUTY_CLEARABLE_FIELDS = ['persona', 'size', 'project', 'assignee', 'member', 'timeout_minutes', 'deep_size'];
/** Deep rounds a duty may run per hour unless it says otherwise. */
export const DEFAULT_DEEP_MAX_PER_HOUR = 4;
export const MAX_DEEP_MAX_PER_HOUR = 100;
export const TEAM_UPDATE_FIELDS = ['name', 'goal', 'rules', 'brief_at'];
const TEAM_CLEARABLE_FIELDS = ['goal', 'rules', 'brief_at'];
export const MEMBER_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]*(?: [\p{L}\p{N}_-]+)*$/u;
export const MEMBER_UPDATE_FIELDS = ['name', 'team', 'role', 'lead', 'size', 'mode'];
const MEMBER_CLEARABLE_FIELDS = ['team', 'role', 'size', 'mode'];

function validateDutyField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (key === 'size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('duty size must be small, medium or large');
    return value;
  }
  if (key === 'deep_size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('duty deep_size must be small, medium or large');
    return value;
  }
  if (key === 'deep_allow_paid') {
    if (typeof value !== 'boolean') throw new Error('duty deep_allow_paid must be true or false');
    return value;
  }
  if (key === 'deep_max_per_hour') {
    const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 0 || n > MAX_DEEP_MAX_PER_HOUR) {
      throw new Error(`duty deep_max_per_hour must be an integer from 0 to ${MAX_DEEP_MAX_PER_HOUR}`);
    }
    return n;
  }
  if (key === 'mode') {
    if (!['read', 'write'].includes(value)) throw new Error('duty mode must be read or write');
    return value;
  }
  if (key === 'timeout_minutes') {
    const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(n) || n < 1 || n > MAX_ROUND_TIMEOUT_MINUTES) {
      throw new Error(`duty timeout_minutes must be an integer from 1 to ${MAX_ROUND_TIMEOUT_MINUTES}`);
    }
    return n;
  }
  if (!validText(value)) throw new Error(`duty ${key} must not be empty`);
  return value;
}

export function validateDuty(input) {
  validateDutyField('goal', input.goal);
  if (input.title !== undefined) validateDutyField('title', input.title);
  if (input.size !== undefined && input.size !== null) validateDutyField('size', input.size);
  if (input.mode !== undefined && input.mode !== null) validateDutyField('mode', input.mode);
  for (const key of ['persona', 'project', 'assignee', 'member']) {
    if (input[key] !== undefined && input[key] !== null) validateDutyField(key, input[key]);
  }
  const timeout = input.timeout_minutes === undefined || input.timeout_minutes === null
    ? null : validateDutyField('timeout_minutes', input.timeout_minutes);
  const deepSize = input.deep_size === undefined || input.deep_size === null ? null : validateDutyField('deep_size', input.deep_size);
  const deepAllowPaid = input.deep_allow_paid === undefined || input.deep_allow_paid === null
    ? false : validateDutyField('deep_allow_paid', input.deep_allow_paid);
  const deepMax = input.deep_max_per_hour === undefined || input.deep_max_per_hour === null
    ? DEFAULT_DEEP_MAX_PER_HOUR : validateDutyField('deep_max_per_hour', input.deep_max_per_hour);
  return { ...input, timeout_minutes: timeout, deep_size: deepSize, deep_allow_paid: deepAllowPaid, deep_max_per_hour: deepMax, title: input.title ?? input.goal.trim().slice(0, 80), size: input.size ?? null, mode: input.mode ?? 'read' };
}

export function validateDutyUpdate(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('duty update needs an object');
  const result = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (!DUTY_UPDATE_FIELDS.includes(key)) throw new Error(`unknown duty field: ${key}`);
    result[key] = validateDutyField(key, value, { nullable: DUTY_CLEARABLE_FIELDS.includes(key) });
  }
  if (!Object.keys(result).length) throw new Error(`duty update needs at least one of ${DUTY_UPDATE_FIELDS.join(', ')}`);
  return result;
}

export function validateDutyPersona(config, duty) {
  if (!duty.persona) return;
  try { loadConfiguredPersona(config, duty.persona, { runMode: duty.mode }); }
  catch (err) { throw new Error(`duty persona '${duty.persona}': ${err.message}`); }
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

export function memberView(db, idOrName) {
  const member = db.getMember(idOrName);
  if (!member) return null;
  const duties = db.listDuties({ status: 'all', memberId: member.id });
  const runs = db.listRuns({ memberId: member.id, limit: 5 });
  const messages = db.listMessages('member', member.id, { limit: 10, conversationOnly: true });
  return { ...member, duties, runs, messages };
}

export function dutyView(db, id) {
  const duty = db.getDuty(id);
  return duty ? {
    ...duty,
    runs: db.listRuns({ kind: 'duty', dutyId: id, limit: 5 }),
    messages: db.listMessages('duty', id, { limit: 5, conversationOnly: true }),
  } : null;
}

export function teamView(db, idOrName) {
  const team = db.getTeam(idOrName);
  if (!team) return null;
  const rawMembers = db.listMembers({ teamId: team.id });
  const latestMemberRuns = db.listLatestRunsByMember(rawMembers.map((m) => m.id));
  const members = rawMembers.map((m) => ({ ...m, last_run: latestMemberRuns.get(m.id) ?? null }));
  const duties = db.listDuties({ status: 'all', teamId: team.id });
  const ids = duties.map((d) => d.id);
  const latestRuns = db.listLatestRunsByDuty(ids);
  const waitingQuestions = db.listWaitingDutyQuestions(ids);
  const responsibilities = duties.map((d) => ({
    ...d,
    last_run: latestRuns.get(d.id) ?? null,
    waiting_question: d.awaiting_reply ? (waitingQuestions.get(d.id) ?? null) : null,
  }));
  const messages = db.listMessages('team', team.id, { limit: 10, conversationOnly: true });
  return { ...team, members, responsibilities, messages, watches: db.listWatches({ teamId: team.id }) };
}

export function buildTeamPrompt(config, team, { lead = null, persona = null, mode = 'write', members = [], otherTeams = [],
  responsibilities = [], brief = false, memory = '', messages = [], unread = [], updates = [], memberUpdates = [],
  wakeReasons = [], now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  parts.push(teamFrame(team, lead));
  parts.push(formatTeamMembers(members));
  const agents = agentsSection(config);
  if (agents) parts.push(agents);
  const peers = otherTeams.filter((other) => other.id !== team.id).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 12);
  if (peers.length) {
    const directory = peers.map((other) => `- ${other.name}${other.paused_at ? ' [paused]' : ''}: ${other.status || 'no recent activity'}`.replace(/\s+/g, ' ').slice(0, 160)).join('\n');
    parts.push(`# Other teams\n\n${directory}\n\nTheir conversations are separate and are not in your context. Look at one only when the user's request needs it, with \`crewboss team show <name>\` or \`crewboss team messages <name> --limit 20\`. To hand work or a question to another team, run \`crewboss team say <name> "<text>" --author "<your name>"\`. Never copy another team's conversation into yours.`);
  }
  if (!brief && unread.length === 0 && wakeReasons.length === 0) {
    parts.push("# Heartbeat round\n\nReview your responsibilities and the user's goals. Pick something useful to move forward: start or adjust a responsibility, launch an agent, or propose an idea. Tell the user in one short message what you are doing. Stay silent only if there is truly nothing useful.");
  }
  if (brief) {
    parts.push(`# Daily brief\n\nIt is time for your daily brief${team.last_brief_on ? ` (last brief: ${team.last_brief_on})` : ''}. Use the unread responsibility updates and recent runs to send ONE concise message within the 200-character rule. Mention the most relevant completed work, progress, or decision needed; omit minor details.`);
  }
  parts.push(formatTeamResponsibilities(responsibilities));
  if (updates.length) parts.push(`# Unread responsibility updates (newest last)\n\n${updates.map((m) => `- ${m.at} ${m.duty_title}: ${m.text}`).join('\n')}`);
  if (memberUpdates.length) parts.push(`# Unread member updates (newest last)\n\n${memberUpdates.map((m) => `- ${m.at} ${m.author ?? 'Member'}: ${m.text}`).join('\n')}`);
  if (memory.trim()) parts.push(memory.trim());
  if (team.digest || messages.length || unread.length) {
    const digest = clipUtf8(team.digest ?? '', 1200);
    const { recent, fresh } = conversationLines(messages, unread, lead?.name ?? team.name, digest);
    parts.push(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n${recent || 'None'}\n\nUnread user messages (newest last):\n${fresh || 'None'}`);
  }
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

export function buildMemberPrompt(config, member, { persona = null, team = null, lead = null, mode = 'write',
  memory = '', runs = [], openTasks = [], messages = [], unread = [], wakeReasons = [], now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  parts.push(memberFrame(member, team, lead));
  if (memory.trim()) parts.push(memory.trim());
  if (runs.length) {
    const [latest, ...older] = runs.slice(0, 5);
    const lines = [`- ${latest.started_at} [${latest.status}]: ${clipChars(latest.summary, 1500)}`];
    if (latest.actions?.length) lines[0] += `; actions: ${clipChars(latest.actions.join('; '), 800)}`;
    for (const run of older) lines.push(`- ${run.started_at} [${run.status}]: ${clipChars(run.summary, 200)}`);
    parts.push(`# Previous runs\n\n${lines.join('\n')}`);
  }
  if (messages.length || unread.length) {
    const { recent, fresh } = conversationLines(messages, unread, member.name, '');
    parts.push(`# Inbox\n\nRecent messages:\n${recent || 'None'}\n\nUnread messages (newest last):\n${fresh || 'None'}`);
  }
  parts.push(formatMemberOpenTasks(openTasks));
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

export function buildDutyPrompt(config, duty, { persona = null, member = null, team = null, memory = '', runs = [], openTasks = [],
  messages = [], unread = [], wakeReasons = [], roundKind = null, now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  const top = team
    ? `# Ongoing responsibility\n\nYou own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes. After a run with meaningful work or a new finding, write a short note for your team in messages. Stay silent only when nothing happened.`
    : FRAME_TOP;
  const frame = team?.rules?.trim()
    ? `${top}\n\n${MESSAGE_STYLE}\n\n${RESPONSIBILITY_NOTE}\n\n# Rules\n\n${team.rules.trim()}\n\nFollow the rules above before applying the general approval guidance below.\n\n${FRAME_APPROVAL}`
    : `${top}\n\n${MESSAGE_STYLE}\n\n${team ? `${RESPONSIBILITY_NOTE}\n\n` : ''}${FRAME_APPROVAL}`;
  parts.push(frame, `# Goal\n\n${duty.goal}`);
  if (team && !persona && !duty.persona && !member?.role) {
    const agents = agentsSection(config);
    if (agents) parts.push(agents);
  }
  if (memory.trim()) parts.push(memory.trim());
  if (runs.length) {
    const [latest, ...older] = runs.slice(0, 5);
    const lines = [`- ${latest.started_at} [${latest.status}]: ${clipChars(latest.summary, 1500)}`];
    if (latest.actions?.length) lines[0] += `; actions: ${clipChars(latest.actions.join('; '), 800)}`;
    for (const run of older) lines.push(`- ${run.started_at} [${run.status}]: ${clipChars(run.summary, 200)}`);
    parts.push(`# Previous runs\n\n${lines.join('\n')}\nDetails: crewboss duty show ${duty.id}`);
  }
  if (duty.digest || messages.length || unread.length) {
    const digest = clipUtf8(duty.digest ?? '', 1200);
    const { recent, fresh } = conversationLines(messages, unread, 'Duty', digest);
    parts.push(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n${recent || 'None'}\n\nUnread user messages (newest last):\n${fresh || 'None'}`);
  }
  if (openTasks.length) parts.push(formatOpenTasks(openTasks).trim());
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (roundKind) parts.push(roundKindSection(config.preamble, roundKind));
  if (duty.mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

const ROUND_KIND_TEXT = {
  en: {
    deep: '# Round type: deep\n\nThis is a deep round. Besides the routine sweep, pick ONE issue and exhaust it: dig until you know the cause or can rule it out. Write in your report what you looked at, even if it ends in nothing.',
    sweep: '# Round type: quick sweep\n\nThis is a quick sweep round. Be fast: do the sweep and whatever can be verified directly, and do NOT get into long investigations; a deep round comes every hour.',
  },
  es: {
    deep: '# Tipo de ronda: profunda\n\nEsta es una ronda profunda. Además del barrido, coge UN asunto y agótalo: investiga hasta saber la causa o poder descartarlo. Escribe en tu informe lo que hayas mirado, aunque acabe en nada.',
    sweep: '# Tipo de ronda: barrido rápido\n\nEsta es una ronda de barrido rápido. Sé rápida: haz el barrido y lo verificable, y NO te metas en investigaciones largas; cada hora llega una ronda profunda.',
  },
};

/** The prompt line that tells the agent which kind of round it got ('deep', 'sweep' or null for no line). */
export function roundKindSection(preamble, kind) {
  if (!kind) return '';
  return ROUND_KIND_TEXT[detectLanguage(preamble)][kind];
}

/**
 * Decide whether a round is deep. Only duties with a deep_size can be; the round is deep when
 * it was woken for a reason or it is the first round of the local clock hour, and the duty has
 * not used its deep_max_per_hour in the last 60 minutes.
 */
export function planRound(db, duty, { wakeReasons = [], runId = null, now = new Date() } = {}) {
  if (!duty.deep_size) return { deep: false, capped: false };
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);
  const wanted = wakeReasons.length > 0 || !db.hasRunSince(duty.id, hourStart.toISOString(), runId);
  if (!wanted) return { deep: false, capped: false };
  const max = duty.deep_max_per_hour ?? DEFAULT_DEEP_MAX_PER_HOUR;
  const used = db.countDeepRuns(duty.id, new Date(now.getTime() - 60 * MINUTES).toISOString());
  return used >= max ? { deep: false, capped: true } : { deep: true, capped: false };
}

export function validateDutyMessage(text) {
  if (!validText(text)) throw new Error('duty message must not be empty');
  if (text.length > 10_000) throw new Error('duty message is longer than 10000 characters');
  return text.trim();
}

export function validateDutyMessageAuthor(author) {
  if (author === undefined) return null;
  if (typeof author !== 'string' || !author.trim() || author.trim().length > 80
    || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(author)) {
    throw new Error('duty message author must be a non-empty string of at most 80 characters without newlines or control characters');
  }
  return author.trim();
}

export function validateDutyMessageAfter(after) {
  if (after === undefined || after === null) return null;
  if (!/^[1-9][0-9]*$/.test(String(after)) || !Number.isSafeInteger(Number(after))) {
    throw new Error('after must be a positive integer');
  }
  return Number(after);
}

/** Validate the shared CLI, HTTP and MCP duty-run feed cursors. */
export function validateDutyRunsOptions({ after = null, limit = null, changedSince = null } = {}) {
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

export function spawnDutyRun(config, dutyId, { dryRun = false, spawn = nodeSpawn, env = process.env } = {}) {
  const args = [BIN_PATH, '--config', config.path, 'duty', 'run', dutyId, ...(dryRun ? ['--dry-run'] : [])];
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

export function sayToDuty(config, db, dutyId, text, { now = new Date().toISOString(), author = undefined } = {}) {
  const duty = db.getDuty(dutyId);
  if (!duty) throw new Error(`duty not found: ${dutyId}`);
  return db.deliver('duty', duty.id, {
    direction: 'in', kind: 'message', text: validateDutyMessage(text), author: validateDutyMessageAuthor(author), at: now,
  });
}

export function sayToMember(config, db, memberIdOrName, text, { now = new Date().toISOString(), author = undefined } = {}) {
  const member = db.getMember(memberIdOrName);
  if (!member) throw new Error(`member not found: ${memberIdOrName}`);
  return db.deliver('member', member.id, {
    direction: 'in', kind: 'message', text: validateDutyMessage(text), author: validateDutyMessageAuthor(author), at: now,
  });
}

async function loadOpenTasksSafe(tracker, filters = {}) {
  if (!tracker || typeof tracker.listTasks !== 'function') return [];
  try {
    return await tracker.listTasks(filters);
  } catch {
    return [];
  }
}

export function sayToTeam(config, db, teamId, text, {
  now = new Date().toISOString(), author = undefined, spawn = nodeSpawn, spawnTeam = undefined, env = process.env, lock = {},
} = {}) {
  const team = db.getTeam(teamId);
  if (!team) throw new Error(`team not found: ${teamId}`);
  const message = db.deliver('team', team.id, {
    direction: 'in', kind: 'message', text: validateDutyMessage(text), author: validateDutyMessageAuthor(author), at: now,
  });
  if (!team.paused_at && !isLockHeld(path.join(config.logsDir, 'teams', `${team.id}.lock`), lock)) {
    if (spawnTeam) spawnTeam(config, team.id, false);
    else spawnTeamRun(config, team.id, { spawn, env });
  }
  return message;
}

export async function deliverMessages(config, db, { clock = Date.now, stderr = process.stderr,
  channelSpawn = undefined } = {}) {
  if (!config.channel) return;
  for (const message of db.undeliveredMessages()) {
    try {
      const response = await runPlugin(config.channel.command, {
        op: 'send', options: config.channel.options,
        args: {
          duty: message.owner_kind === 'duty' ? { id: message.owner_id, title: message.duty_title } : null,
          team: message.team_id ? { id: message.team_id, name: message.team_name } : null,
          kind: message.kind, text: message.text, message_id: message.id,
        },
      }, { cwd: config.root, timeoutSeconds: config.channel.timeout_seconds,
        ...(channelSpawn ? { spawn: channelSpawn } : {}) });
      if (typeof response?.error === 'string') throw new Error(response.error);
      if (!response || !response.result || !(response.result.ref === null || typeof response.result.ref === 'string')) {
        throw new Error('invalid channel result');
      }
      db.markMessageDelivered(message.id, response.result.ref, nowDate(clock).toISOString());
    } catch (err) { stderr.write(`${message.owner_kind} ${message.owner_id}: channel warning: ${err.message}\n`); }
  }
}

async function runWithSession({ usable, prompt, runDir, workDir, mode, allowedTools, disallowedTools, config,
  notify, timeoutSeconds, session, launch, stdout, stderr, clock, ownerLabel, setSession }) {
  const attempt = (candidates, sess) => launchRound({ candidates, prompt, runDir, workDir, options: {
    mode, allowedTools, disallowedTools, storeDir: path.dirname(storePath(config.root)),
    env: { CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: notify },
    timeoutSeconds, session: sess, checkStartup: true, launcher: launch, stdout, stderr,
  } });
  const failed = (r) => !r.chosen || r.error || r.proc?.returncode;
  let activeSession = session;
  let result;
  if (activeSession?.resume) {
    // Resuming only makes sense on claude: no fallback to other tools on this attempt.
    result = await attempt([usable[0]], activeSession);
    if (failed(result)) {
      const note = `Resuming session ${activeSession.id} failed; retrying once with a new session`;
      fs.appendFileSync(path.join(runDir, 'agent.log'), `\n${note}\n`);
      stderr.write(`${ownerLabel}: ${note}\n`);
      activeSession = { id: randomUUID(), resume: false, startedAt: nowDate(clock).toISOString() };
      result = await attempt(usable, activeSession);
    }
  } else {
    result = await attempt(usable, activeSession);
  }
  if (result.chosen) {
    if (result.chosen.tool === 'claude' && activeSession) setSession(activeSession.id, activeSession.startedAt);
    else setSession(null, null);
  }
  return result;
}

/** Execute one duty. A held lock creates no run, so tick remains cheap and safe. */
export async function runDuty(config, duty, {
  store = undefined, tracker = undefined, launch = runners.launch, quota = undefined, clock = Date.now,
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false, channelSpawn = undefined,
} = {}) {
  const db = store ?? openStore(config.root);
  const base = path.join(config.logsDir, 'duties');
  const release = dryRun ? null : acquireLock(path.join(base, `${duty.id}.lock`), lock);
  try {
    if (!dryRun && !release) return 0;
    const current = db.getDuty(duty.id) ?? duty;
    const member = current.member_id ? db.getMember(current.member_id) : null;
    const team = member?.team_id ? db.getTeam(member.team_id) : null;
    if (!dryRun && (member?.paused_at || team?.paused_at)) return 0;
    const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: db });
    const round = dryRun ? null : beginRound(db, { kind: 'duty', name: current.title, dutyId: current.id,
      memberId: member?.id ?? null, base: path.join(base, current.id), when: nowDate(clock), startedAt: nowDate(clock).toISOString() });
    const runDir = round?.runDir ?? null;
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }
    const runId = round?.id ?? null;
    const allUnread = db.unreadMessages('duty', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    const planWakes = [...wakeReasons, ...unread.map((m) => m.text.trim()).filter(Boolean)];
    let status = 'error'; let summary = ''; let actions = []; let nextCheckAt = new Date(clock() + 60 * MINUTES).toISOString();
    let chosen = null; let agentExit = null;
    let report = { findings: [] }; let body = ''; let warning = null; let unreadIds = [];
    try {
      const effectivePersonaName = current.persona ?? member?.role ?? null;
      const persona = effectivePersonaName ? loadConfiguredPersona(config, effectivePersonaName, { runMode: current.mode }) : null;
      const size = current.size ?? member?.size ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      // Normal rounds never use paid models. Only a deep round of a duty with deep_allow_paid may.
      let { usable, skipped } = await selectRoundCandidates(config, { tier: size, allowPaid: false, quota: check });
      const plan = planRound(db, current, { wakeReasons: planWakes, runId, now: nowDate(clock) });
      let deepCandidates = [];
      let deepNote = null;
      if (plan.deep) {
        const deepSel = await selectRoundCandidates(config, { tier: current.deep_size,
          allowPaid: current.deep_allow_paid === true, quota: check });
        if (deepSel.usable.length) {
          deepCandidates = deepSel.usable;
          // The normal candidates stay behind the deep ones as startup fallback.
          usable = [...deepSel.usable, ...usable];
        } else {
          deepNote = `Deep round wanted (${current.deep_size}) but no usable candidate (${deepSel.skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ')}); running as ${size}`;
        }
      } else if (plan.capped) {
        deepNote = `Deep round skipped: ${current.deep_max_per_hour} deep rounds already in the last hour; running as ${size}`;
      }
      const roundKind = !current.deep_size ? null : deepCandidates.length ? 'deep' : 'sweep';
      const scopes = [
        'global', `duty:${current.id}`,
        ...(member ? [`member:${member.id}`] : []),
        ...(team ? [`team:${team.id}`] : []),
        ...(effectivePersonaName ? [`persona:${effectivePersonaName}`] : []),
        ...(current.project ? [`project:${current.project}`] : []),
      ];
      const openTasks = current.project ? await activeTracker.openTasks(current.project) : [];
      const now = nowDate(clock);
      const prompt = buildDutyPrompt(config, current, {
        persona, member, team, memory: memorySection(db, scopes, config.memoryMaxBytes),
        runs: db.listRuns({ kind: 'duty', dutyId: current.id, limit: 6 }).filter((r) => r.id !== runId && r.ended_at).slice(0, 5),
        openTasks, messages: db.listMessages('duty', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
        unread, wakeReasons, roundKind, now,
      });
      unreadIds = allUnread.map((m) => m.id);
      const lastRun = db.listRuns({ kind: 'duty', dutyId: duty.id, limit: 3 }).find((r) => r.id !== runId && r.ended_at);
      const session = usable[0]?.tool === 'claude' ? planSession(current, lastRun, now) : null;
      if (dryRun) {
        stdout.write(`${JSON.stringify({ candidate: usable[0] ?? null, deep: deepCandidates.length > 0, deep_note: deepNote, skipped, session: session && { id: session.id, resume: session.resume }, prompt }, null, 2)}\n`);
        return 0;
      }
      writeRoundPrompt(runDir, prompt);
      if (deepNote) fs.appendFileSync(path.join(runDir, 'agent.log'), `${deepNote}\n`);
      // Leave the plan on the run before launching, so a round that dies still counts against the hourly cap.
      const recordPlan = (candidate) => {
        const deepChosen = candidate ? deepCandidates.includes(candidate) : deepCandidates.length > 0;
        db.setRunPlan(runId, {
          deep: deepChosen,
          tier: deepChosen ? current.deep_size : size,
          model: candidate ? formatCandidateLabel(candidate) : null,
        });
      };
      recordPlan(usable[0] ?? null);
      if (!usable.length) {
        status = 'skipped'; summary = `No usable candidate: ${skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ')}`;
      } else {
        const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
        if (!isDir(workDir)) throw new Error(`working directory not found: ${workDir}`);
        const allowedTools = persona?.allowedTools ?? [];
        const disallowedTools = persona?.disallowedTools ?? [];
        if (persona) {
          assertRoundCommunication(usable, disallowedTools, `persona '${persona.name}' disallowed_tools`);
          writeRoundPrompt(runDir, prompt);
        }
        const result = await runWithSession({
          usable, prompt, runDir, workDir, mode: duty.mode, allowedTools, disallowedTools, config,
          notify: `duty:${duty.id}`, timeoutSeconds: (current.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES) * 60,
          session, launch, stdout, stderr, clock, ownerLabel: `duty ${duty.id}`,
          setSession: (sid, startedAt) => db.setDutySession(duty.id, sid, startedAt),
        });
        chosen = result.chosen;
        agentExit = result.proc?.returncode ?? null;
        if (result.chosen) recordPlan(result.chosen);
        if (!result.chosen) throw new Error('all candidates failed at startup');
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const answer = result.answer;
        const parsed = parseReport(answer, { kind: 'duty', now: nowDate(clock) });
        status = parsed.status === 'done' ? 'done' : parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary; actions = parsed.actions; nextCheckAt = parsed.nextCheckAt; warning = parsed.warning;
        report = parsed; body = agentMarkdown(answer);
      }
    } catch (err) {
      if (dryRun) throw err;
      summary = err.message;
    }
    if (warning) fs.appendFileSync(path.join(runDir, 'agent.log'), `\nWarning: ${warning}\n`);
    if (status === 'error') fs.appendFileSync(path.join(runDir, 'agent.log'), `\nError: ${summary}\n`);
    const runStatus = status === 'done' ? 'ok' : status;
    if (duty.project) {
      try {
        const source = `duty:${duty.id}`;
        const output = await publishRoutineReport(activeTracker, { name: source, project: duty.project, assignee: duty.assignee ?? '' },
          { findings: report.findings, summary }, { title: `${duty.title} ${nowDate(clock).toLocaleString()}`, body: body || summary, status: runStatus });
        db.recordReport({ runId, project: duty.project, source, title: duty.title, status: runStatus, summary,
          body: body || summary, findings: output.findings });
      } catch (err) { stderr.write(`duty ${duty.id}: reporting error: ${err.message}\n`); }
    }
    const memoryScope = `duty:${duty.id}`;
    for (const note of report.memory ?? []) db.addMemory({ scope: memoryScope, text: note, author: memoryScope });
    const previous = db.listRuns({ kind: 'duty', dutyId: duty.id, limit: 2 }).find((r) => r.id !== runId);
    const endedIso = nowDate(clock).toISOString();
    finishRound(db, runId, { status: runStatus, summary, actions, digest: report.digest, nextCheckAt,
      tool: chosen?.tool ?? null, model: chosen ? formatCandidateLabel(chosen) : undefined, exitCode: agentExit,
      readMessageIds: unreadIds, endedAt: endedIso });
    const pendingReply = db.unreadMessages('duty', duty.id).length > 0;
    const outgoing = [];
    for (const message of report.messages ?? []) {
      outgoing.push(db.deliver('duty', duty.id, { direction: 'out', kind: team ? 'update' : 'message', text: message, at: endedIso }));
    }
    if (report.question) {
      outgoing.push(db.deliver('duty', duty.id, { direction: 'out', kind: 'question', text: report.question, at: endedIso }));
      if (!pendingReply) db.setDutyAwaitingReply(duty.id, true, endedIso);
    }
    if (status === 'error' && previous?.status !== 'error') {
      const latestIncoming = db.listMessages('duty', duty.id, { conversationOnly: true }).reverse().find((m) => m.direction === 'in');
      const retryNotice = detectLanguage(latestIncoming?.text ?? duty.goal) === 'es'
        ? 'No he podido terminarlo; lo reintento en un rato.'
        : "I couldn't finish that; I'll retry shortly.";
      outgoing.push(db.deliver('duty', duty.id, { direction: 'out', kind: 'error', text: retryNotice, at: endedIso }));
    }
    for (const message of outgoing) {
      if (message.text.length > 300) fs.appendFileSync(path.join(runDir, 'agent.log'), `long message: ${message.text.length} chars\n`);
    }
    if (team && outgoing.some((message) => message.kind === 'update')) {
      db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: `update from ${duty.title}`, at: endedIso });
    }
    if (status === 'done' && !pendingReply) db.setDutyStatus(duty.id, 'done', endedIso);
    await deliverMessages(config, db, { clock, stderr, channelSpawn });
    writeJson(path.join(runDir, 'status.json'), { status: runStatus, summary, actions,
      next_check_at: db.getDuty(duty.id).next_check_at, warning });
    return status === 'error' ? 1 : 0;
  } finally {
    release?.();
    if (!store) db.close();
  }
}

/** Execute one team round (the team lead's work). A held lock creates no run, so tick remains cheap and safe. */
export async function runTeam(config, team, {
  store = undefined, tracker = undefined, launch = runners.launch, quota = undefined, clock = Date.now,
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false, channelSpawn = undefined, brief: forceBrief = false,
} = {}) {
  const db = store ?? openStore(config.root);
  const base = path.join(config.logsDir, 'teams');
  const release = dryRun ? null : acquireLock(path.join(base, `${team.id}.lock`), lock);
  try {
    if (!dryRun && !release) return 0;
    const current = db.getTeam(team.id) ?? team;
    if (!dryRun && current.paused_at) return 0;
    const lead = db.getTeamLead(current.id);
    const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: db });
    const round = dryRun ? null : beginRound(db, { kind: 'team', name: current.name, teamId: current.id,
      memberId: lead?.id ?? null, base: path.join(base, current.id), when: nowDate(clock), startedAt: nowDate(clock).toISOString() });
    const runDir = round?.runDir ?? null;
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }
    const runId = round?.id ?? null;
    const fullTeam = { ...current, watches: db.listWatches({ teamId: current.id }) };
    const allUnread = db.unreadMessages('team', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    let status = 'error'; let summary = ''; let actions = []; let nextCheckAt = new Date(clock() + 60 * MINUTES).toISOString();
    let chosen = null; let agentExit = null;
    let report = { findings: [] }; let warning = null; let unreadIds = []; let updateIds = []; let leadUpdateIds = []; let brief = false;
    try {
      const persona = lead?.role ? loadConfiguredPersona(config, lead.role, { runMode: lead.mode ?? null }) : null;
      const mode = lead?.mode ?? persona?.mode ?? 'write';
      const size = lead?.size ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      const { usable, skipped } = await selectRoundCandidates(config, { tier: size, allowPaid: false, quota: check });
      const scopes = [
        'global', `team:${current.id}`,
        ...(lead ? [`member:${lead.id}`] : []),
        ...(lead?.role ? [`persona:${lead.role}`] : []),
      ];
      const updates = db.unreadTeamUpdates(current.id);
      const memberUpdates = lead ? db.unreadMessages('member', lead.id, { kind: 'update' }) : [];
      const now = nowDate(clock);
      brief = Boolean(forceBrief || (unread.length === 0 && isBriefDue(current, now)));
      const teamMembers = db.listMembers({ teamId: current.id });
      const memberLatestRuns = db.listLatestRunsByMember(teamMembers.map((m) => m.id));
      const allOpenTasks = teamMembers.length ? await loadOpenTasksSafe(activeTracker, {}) : [];
      const tasksByAssignee = new Map();
      for (const t of allOpenTasks) {
        if (!t.assignee) continue;
        const list = tasksByAssignee.get(t.assignee) ?? [];
        list.push(t);
        tasksByAssignee.set(t.assignee, list);
      }
      const members = teamMembers.map((m) => ({
        ...m,
        open_tasks: tasksByAssignee.get(m.name) ?? [],
        last_run: memberLatestRuns.get(m.id) ?? null,
      }));
      const owned = db.listDuties({ status: 'all', teamId: current.id });
      const ownedIds = owned.map((d) => d.id);
      const latestRuns = db.listLatestRunsByDuty(ownedIds);
      const briefRuns = brief ? db.listRunsByDutyBatch(ownedIds, { since: current.last_brief_on ? `${current.last_brief_on}T00:00:00` : null, limitPerDuty: 5 }) : new Map();
      const waitingQuestions = db.listWaitingDutyQuestions(ownedIds);
      const responsibilities = owned.map((d) => ({
        ...d,
        last_run: latestRuns.get(d.id) ?? null,
        recent_runs: brief ? (briefRuns.get(d.id) ?? []) : [],
        waiting_question: d.awaiting_reply ? (waitingQuestions.get(d.id) ?? null) : null,
      }));
      const prompt = buildTeamPrompt(config, fullTeam, {
        lead, persona, mode, members, otherTeams: db.listTeams(), responsibilities, brief,
        memory: memorySection(db, scopes, config.memoryMaxBytes),
        messages: db.listMessages('team', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
        unread, updates, memberUpdates, wakeReasons, now,
      });
      unreadIds = allUnread.map((m) => m.id);
      updateIds = updates.map((m) => m.id);
      leadUpdateIds = memberUpdates.map((m) => m.id);
      const lastRun = db.listRuns({ kind: 'team', teamId: current.id, limit: 3 }).find((r) => r.id !== runId && r.ended_at);
      const session = usable[0]?.tool === 'claude' ? planSession(current, lastRun, now) : null;
      if (dryRun) {
        stdout.write(`${JSON.stringify({ candidate: usable[0] ?? null, skipped, session: session && { id: session.id, resume: session.resume }, prompt }, null, 2)}\n`);
        return 0;
      }
      writeRoundPrompt(runDir, prompt);
      const recordPlan = (candidate) => {
        db.setRunPlan(runId, { deep: false, tier: size, model: candidate ? formatCandidateLabel(candidate) : null });
      };
      recordPlan(usable[0] ?? null);
      if (!usable.length) {
        status = 'skipped'; summary = `No usable candidate: ${skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ')}`;
      } else {
        const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
        if (!isDir(workDir)) throw new Error(`working directory not found: ${workDir}`);
        const allowedTools = persona?.allowedTools ?? [];
        const disallowedTools = persona?.disallowedTools ?? [];
        if (persona) {
          assertRoundCommunication(usable, disallowedTools, `persona '${persona.name}' disallowed_tools`);
          writeRoundPrompt(runDir, prompt);
        }
        const result = await runWithSession({
          usable, prompt, runDir, workDir, mode, allowedTools, disallowedTools, config,
          notify: `team:${current.id}`, timeoutSeconds: (current.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES) * 60,
          session, launch, stdout, stderr, clock, ownerLabel: `team ${current.id}`,
          setSession: (sid, startedAt) => db.setTeamSession(current.id, sid, startedAt),
        });
        chosen = result.chosen;
        agentExit = result.proc?.returncode ?? null;
        if (result.chosen) recordPlan(result.chosen);
        if (!result.chosen) throw new Error('all candidates failed at startup');
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const parsed = parseReport(result.answer, { kind: 'team', now: nowDate(clock) });
        status = parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary; actions = parsed.actions; nextCheckAt = parsed.nextCheckAt; warning = parsed.warning;
        report = parsed;
      }
    } catch (err) {
      if (dryRun) throw err;
      summary = err.message;
    }
    if (warning) fs.appendFileSync(path.join(runDir, 'agent.log'), `\nWarning: ${warning}\n`);
    if (status === 'error') fs.appendFileSync(path.join(runDir, 'agent.log'), `\nError: ${summary}\n`);
    const memoryScope = `team:${current.id}`;
    for (const note of report.memory ?? []) db.addMemory({ scope: memoryScope, text: note, author: memoryScope });
    const previous = db.listRuns({ kind: 'team', teamId: current.id, limit: 2 }).find((r) => r.id !== runId);
    const endedIso = nowDate(clock).toISOString();
    finishRound(db, runId, { status, summary, actions, digest: report.digest, nextCheckAt,
      tool: chosen?.tool ?? null, model: chosen ? formatCandidateLabel(chosen) : undefined, exitCode: agentExit,
      readMessageIds: unreadIds, readUpdateIds: updateIds, readLeadUpdateIds: leadUpdateIds, endedAt: endedIso });
    if (brief && (status === 'ok' || status === 'issues')) {
      db.setTeamLastBrief(current.id, localDateString(nowDate(clock)), endedIso);
    }
    const pendingReply = db.unreadMessages('team', current.id).length > 0;
    const outgoing = [];
    for (const message of report.messages ?? []) {
      outgoing.push(db.deliver('team', current.id, { direction: 'out', kind: 'message', text: message, at: endedIso }));
    }
    if (report.question) {
      outgoing.push(db.deliver('team', current.id, { direction: 'out', kind: 'question', text: report.question, at: endedIso }));
      if (!pendingReply) db.clearTeamNextCheck(current.id, endedIso);
    }
    if (status === 'error' && previous?.status !== 'error') {
      const latestIncoming = db.listMessages('team', current.id, { conversationOnly: true }).reverse().find((m) => m.direction === 'in');
      const retryNotice = detectLanguage(latestIncoming?.text ?? current.goal ?? current.name) === 'es'
        ? 'No he podido terminarlo; lo reintento en un rato.'
        : "I couldn't finish that; I'll retry shortly.";
      outgoing.push(db.deliver('team', current.id, { direction: 'out', kind: 'error', text: retryNotice, at: endedIso }));
    }
    for (const message of outgoing) {
      if (message.text.length > 300) fs.appendFileSync(path.join(runDir, 'agent.log'), `long message: ${message.text.length} chars\n`);
    }
    await deliverMessages(config, db, { clock, stderr, channelSpawn });
    writeJson(path.join(runDir, 'status.json'), { status, summary, actions,
      next_check_at: db.getTeam(current.id).next_check_at, warning });
    return status === 'error' ? 1 : 0;
  } finally {
    release?.();
    if (!store) db.close();
  }
}

/** Execute one member shift. A held lock creates no run, so tick remains cheap and safe. */
export async function runMember(config, member, {
  store = undefined, tracker = undefined, launch = runners.launch, quota = undefined, clock = Date.now,
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false, channelSpawn = undefined,
} = {}) {
  const db = store ?? openStore(config.root);
  const current = db.getMember(member.id ?? member) ?? member;
  const base = path.join(config.logsDir, 'members');
  const release = dryRun ? null : acquireLock(path.join(base, `${current.id}.lock`), lock);
  try {
    if (!dryRun && !release) return 0;
    const team = current.team_id ? db.getTeam(current.team_id) : null;
    if (!dryRun && (current.paused_at || team?.paused_at)) return 0;
    const lead = team ? db.getTeamLead(team.id) : null;
    const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: db });
    const round = dryRun ? null : beginRound(db, { kind: 'member', name: current.name, memberId: current.id,
      base: path.join(base, current.id), when: nowDate(clock), startedAt: nowDate(clock).toISOString() });
    const runDir = round?.runDir ?? null;
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }
    const runId = round?.id ?? null;
    const allUnread = db.unreadMessages('member', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    let status = 'error'; let summary = ''; let actions = [];
    let chosen = null; let agentExit = null;
    let report = { findings: [] }; let warning = null; let unreadIds = [];
    try {
      const persona = current.role ? loadConfiguredPersona(config, current.role, { runMode: current.mode ?? null }) : null;
      const mode = current.mode ?? persona?.mode ?? 'write';
      const size = current.size ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      const { usable, skipped } = await selectRoundCandidates(config, { tier: size, allowPaid: false, quota: check });
      const scopes = [
        'global', `member:${current.id}`,
        ...(team ? [`team:${team.id}`] : []),
        ...(current.role ? [`persona:${current.role}`] : []),
      ];
      const openTasks = await loadOpenTasksSafe(activeTracker, { assignee: current.name });
      const now = nowDate(clock);
      const prompt = buildMemberPrompt(config, current, {
        persona, team, lead, mode,
        memory: memorySection(db, scopes, config.memoryMaxBytes),
        runs: db.listRuns({ memberId: current.id, limit: 6 }).filter((r) => r.id !== runId && r.ended_at).slice(0, 5),
        openTasks,
        messages: db.listMessages('member', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
        unread, wakeReasons, now,
      });
      unreadIds = allUnread.map((m) => m.id);
      if (dryRun) {
        stdout.write(`${JSON.stringify({ candidate: usable[0] ?? null, skipped, prompt }, null, 2)}\n`);
        return 0;
      }
      writeRoundPrompt(runDir, prompt);
      const recordPlan = (candidate) => {
        db.setRunPlan(runId, { deep: false, tier: size, model: candidate ? formatCandidateLabel(candidate) : null });
      };
      recordPlan(usable[0] ?? null);
      if (!usable.length) {
        status = 'skipped'; summary = `No usable candidate: ${skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ')}`;
      } else {
        const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
        if (!isDir(workDir)) throw new Error(`working directory not found: ${workDir}`);
        const allowedTools = persona?.allowedTools ?? [];
        const disallowedTools = persona?.disallowedTools ?? [];
        if (persona) {
          assertRoundCommunication(usable, disallowedTools, `persona '${persona.name}' disallowed_tools`);
          writeRoundPrompt(runDir, prompt);
        }
        const result = await launchRound({
          candidates: usable, prompt, runDir, workDir, options: {
            mode, allowedTools, disallowedTools, storeDir: path.dirname(storePath(config.root)),
            env: { CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: `member:${current.id}` },
            timeoutSeconds: DEFAULT_ROUND_TIMEOUT_MINUTES * 60, checkStartup: true, launcher: launch, stdout, stderr,
          },
        });
        chosen = result.chosen;
        agentExit = result.proc?.returncode ?? null;
        if (result.chosen) recordPlan(result.chosen);
        if (!result.chosen) throw new Error('all candidates failed at startup');
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const parsed = parseReport(result.answer, { kind: 'member', now: nowDate(clock) });
        status = parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary; actions = parsed.actions; warning = parsed.warning;
        report = parsed;
      }
    } catch (err) {
      if (dryRun) throw err;
      summary = err.message;
    }
    if (warning) fs.appendFileSync(path.join(runDir, 'agent.log'), `\nWarning: ${warning}\n`);
    if (status === 'error') fs.appendFileSync(path.join(runDir, 'agent.log'), `\nError: ${summary}\n`);
    const memoryScope = `member:${current.id}`;
    for (const note of report.memory ?? []) db.addMemory({ scope: memoryScope, text: note, author: memoryScope });
    const endedIso = nowDate(clock).toISOString();
    finishRound(db, runId, {
      status, summary, actions, nextCheckAt: null,
      tool: chosen?.tool ?? null, model: chosen ? formatCandidateLabel(chosen) : undefined, exitCode: agentExit,
      readMessageIds: unreadIds, endedAt: endedIso,
    });
    const outgoing = [];
    if (team && current.lead) {
      for (const text of report.messages ?? []) {
        outgoing.push(db.deliver('team', team.id, { direction: 'out', kind: 'message', text, author: current.name, at: endedIso }));
      }
      if (report.question) {
        outgoing.push(db.deliver('team', team.id, { direction: 'out', kind: 'question', text: report.question, author: current.name, at: endedIso }));
      }
      await deliverMessages(config, db, { clock, stderr, channelSpawn });
    } else if (team && lead) {
      for (const text of report.messages ?? []) {
        outgoing.push(db.deliver('member', current.id, { direction: 'out', kind: 'update', text, at: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text, author: current.name, at: endedIso });
      }
      if (report.question) {
        outgoing.push(db.deliver('member', current.id, { direction: 'out', kind: 'question', text: report.question, at: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text: `Question: ${report.question}`, author: current.name, at: endedIso });
      }
      if (outgoing.length) {
        db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: `update from ${current.name}`, at: endedIso });
      }
    } else {
      for (const text of report.messages ?? []) {
        outgoing.push(db.deliver('member', current.id, { direction: 'out', kind: 'message', text, at: endedIso }));
      }
      if (report.question) {
        outgoing.push(db.deliver('member', current.id, { direction: 'out', kind: 'question', text: report.question, at: endedIso }));
      }
    }
    for (const message of outgoing) {
      if (message.text.length > 300) fs.appendFileSync(path.join(runDir, 'agent.log'), `long message: ${message.text.length} chars\n`);
    }
    writeJson(path.join(runDir, 'status.json'), { status, summary, actions, warning });
    return status === 'error' ? 1 : 0;
  } finally {
    release?.();
    if (!store) db.close();
  }
}

export async function tick(config, options = {}) {
  const db = options.store ?? openStore(config.root);
  const release = acquireLock(path.join(config.logsDir, 'duties', 'tick.lock'), options.lock ?? {});
  try {
    if (!release) return 0;
    db.reapOrphanRounds(config.logsDir, options.lock ?? {});
    await deliverMessages(config, db, options);
    const now = nowDate(options.clock ?? Date.now);
    const nowIso = now.toISOString();
    for (const watch of db.listWatches({ due: nowIso })) {
      if (db.getTeam(watch.team_id)?.paused_at) continue;
      await runWatch(config, db, watch, { now, stderr: options.stderr ?? process.stderr,
        ...(options.watchSpawn ? { spawnProcess: options.watchSpawn } : {}),
        ...(options.watchKill ? { kill: options.watchKill } : {}), env: options.env ?? process.env });
    }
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
        spawnTeamRun(config, team.id, { spawn: options.spawn, env: options.env });
      } catch (err) {
        (options.stderr ?? process.stderr).write(`team ${team.id}: spawn warning: ${err.message}\n`);
      }
    }
    for (const member of db.listDueMembers()) {
      if (isLockHeld(path.join(config.logsDir, 'members', `${member.id}.lock`), options.lock ?? {})) continue;
      try {
        spawnMemberRun(config, member.name, { spawn: options.spawn, env: options.env });
      } catch (err) {
        (options.stderr ?? process.stderr).write(`member ${member.name}: spawn warning: ${err.message}\n`);
      }
    }
    const due = db.listDuties({ status: 'active', due: nowIso });
    let code = 0;
    for (const duty of due) {
      if (duty.member_id && db.getMember(duty.member_id)?.paused_at) continue;
      if (duty.team_id && db.getTeam(duty.team_id)?.paused_at) continue;
      const result = await runDuty(config, duty, { ...options, store: db });
      if (result) code = result;
    }
    return code;
  } finally { release?.(); if (!options.store) db.close(); }
}
