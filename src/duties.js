/** Ongoing goals and dot personal assistants carried forward through scoped memory and run history. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, selectCandidates } from './candidates.js';
import { assertCommunicationAllowed, detectLanguage } from './events.js';
import { isDir } from './fsutil.js';
import { acquireLock, isLockHeld } from './lock.js';
import { memorySection } from './memory.js';
import { describeConfiguredPersonas, loadConfiguredPersona } from './personas.js';
import { makeQuotaChecker } from './quota.js';
import { runPlugin } from './plugin.js';
import { newRunDir } from './rundir.js';
import { agentMarkdown, formatOpenTasks, JSON_BLOCK_RE, parseReport, publishRoutineReport } from './routines.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';
import { makeTracker } from './trackers/index.js';
import { BIN_PATH } from './units.js';
import { writeJson } from './fsutil.js';
import { runWatch } from './watches.js';

export const DUTY_STATUSES = ['active', 'paused', 'done'];
const MINUTES = 60_000;
/** A round resumes the previous Claude conversation only if that round ended OK less than this long ago. */
export const SESSION_RESUME_WINDOW_MS = 3 * 60 * MINUTES;
/** A conversation older than this (since it was opened) is dropped and a new one starts. */
export const SESSION_MAX_AGE_MS = 24 * 60 * MINUTES;
/** Statuses of a finished round that count as healthy (issues = it worked and found problems). */
const SESSION_OK_STATUSES = ['ok', 'issues'];
/** Time limit of one round when the duty sets no timeout_minutes of its own. */
export const DEFAULT_ROUND_TIMEOUT_MINUTES = 60;
export const MAX_ROUND_TIMEOUT_MINUTES = 24 * 60;
const MAX_WAKE_REASON_CHARS = 2000;
const DAY = 24 * 60;
const RECENT_MESSAGE_LIMIT = 10;
const CONVERSATION_BYTES = 4096;
const TRUNCATED = ' [truncated]';
const BRIEF_AT_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const FRAME_TOP = `# Ongoing duty

You own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes.
After every run in which you did something or learned something new, send ONE short message with what you did, what you found (with numbers when you have them), and what you will do next. Stay silent only when nothing happened. The user's stated preferences about how often or how much to report override this; record them in memory with a note starting PREFERENCE: and follow them.`;
const RESPONSIBILITY_NOTE = `Your messages go to your dot, not directly to the user. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings. Use question when you need the user's answer.`;
const MESSAGE_STYLE = `# How to write messages

Write like a person in a chat: use 1–2 short sentences per message, put the most important thing first, and use plain text (no headings, bold, bullet lists, file paths, or commit IDs unless the user asks). Each message: at most 200 characters, 1–2 sentences, no lists, at most one number unless the user asked for numbers. Details only when asked. Send one message per turn unless the user asked several things. If there is more detail, offer it in one sentence and give it only when asked. Honor the user's PREFERENCE notes about what to report within this length rule. Put the detailed account in summary, actions, and findings (stored and shown in the activity view), not in messages.`;
const FRAME_APPROVAL = `Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory with a note starting APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.
End your answer with ONE fenced \`\`\`json block containing:
{"summary":"...","actions":["..."],"digest":"rolling conversation summary","next_check_in_minutes":180,"status":"active","memory":["durable lesson or preference"],"messages":["optional message"],"question":"optional question","findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}
Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.
Use status done only when the goal is complete. Choose the shortest interval in which you can make useful progress (keep working on the next actions instead of waiting for new metrics); use long waits only when you are blocked on something that changes slowly.
Actions, memory, findings, messages, and question are optional. Omit them when empty or when there is nothing to send or ask.
`;

function dotFrame(dot) {
  const parts = [
    `# Assistant: ${dot.name}`,
    `You are ${dot.name}, the user's personal assistant. You own ongoing responsibilities and talk directly to the user in natural language.`,
  ];
  if (dot.rules?.trim()) {
    parts.push(`# Rules\n\n${dot.rules.trim()}\n\nAlways follow these rules above any general guidance below.`);
  }
  parts.push([
    MESSAGE_STYLE,
    'Answer every unread user message now; always send at least one item in messages back when replying to the user.',
    'You are the single voice for your responsibilities. Relay every concrete result to the user in ONE short sentence: something published or shipped, a metric that moved, money, a blocker, or a decision needed. Merge several updates into one message. Stay silent only in rounds with no result. Send at most one proactive (unprompted) message per dot round.',
    'Decide what to do: answer from what you know, take on a new ongoing responsibility, change/pause/stop one, launch an agent, manage tasks, or remember a preference.',
    'You can manage your responsibilities and tools with the crewboss CLI available on PATH (CREWBOSS_CONFIG is already set):',
    `- crewboss duty add "<goal>" --dot ${dot.id} [--mode read|write] [--title "..."] [--persona P] [--size S] [--project P] [--assignee A]`,
    `- crewboss duty list --dot ${dot.id}`,
    `- crewboss watch add --dot ${dot.id} --name "Signal" --every 15 "read-only command"`,
    `- crewboss watch list --dot ${dot.id} | crewboss watch show|pause|resume|rm <id>`,
    'Create watches yourself for signals that matter to the user’s goals: sales, signups, traffic, errors, new comments, deadlines. Use read-only commands that print a short stable summary; omit timestamps that change on every run. Remove noisy watches.',
    'On every round, check dates and deadlines in your responsibilities’ goals, memory and conversation. If anything is due within about 48 hours, act now or ask for approval now instead of waiting.',
    '- crewboss duty show|update|pause|resume|rm <id>',
    '- crewboss duty say <id> "<text>"',
    '- crewboss agent <persona> "<task>"',
    '- crewboss task list|show|add|update|done|comment ...',
    `- crewboss memory add "<text>" --scope dot:${dot.id} | crewboss memory list|search|rm ...`,
    'Record user preferences in memory starting with PREFERENCE:.',
    "Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory starting with APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.",
    "Set next_check_in_minutes for your next useful check (15 minutes to 7 days); if you omit it or use null, your next home round is in 180 minutes.",
    'In read mode, only investigate and propose actions; do not make changes.',
    'End your answer with ONE fenced ```json block containing:',
    '{"summary":"...","actions":["..."],"digest":"rolling conversation summary","messages":["reply to the user"],"question":"optional question","memory":["PREFERENCE: ..."],"next_check_in_minutes":null,"status":"active"}',
    "Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.",
    'next_check_in_minutes is optional for the home conversation (omit or null for a 180-minute heartbeat; otherwise 15 minutes to 7 days). actions, digest, memory, question, and findings are optional.',
  ].join('\n'));
  parts.push(`# Watches\n\n${dot.watches?.length ? dot.watches.map((w) => `- ${w.name} (${w.id}): every ${w.every_minutes} min, last change ${w.last_change_at ?? 'never'}, last error ${w.last_error ?? 'none'} [${w.status}]`).join('\n') : 'None.'}`);
  return parts.join('\n\n');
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

function formatDotResponsibilities(responsibilities) {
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

export function isBriefDue(dot, now = new Date()) {
  if (!dot?.brief_at || dot.paused_at) return false;
  const today = localDateString(now);
  if (dot.last_brief_on && dot.last_brief_on >= today) return false;
  return localTimeHHMM(now) >= dot.brief_at;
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
 * finished round before this one. Resume only when the duty has a session opened < 24 h ago and
 * the last round ended healthy < 3 h ago; otherwise open a new session (id chosen here).
 */
export function planSession(duty, lastRun, now = new Date(), newId = randomUUID) {
  const t = now.getTime();
  const opened = duty.session_started_at ? Date.parse(duty.session_started_at) : NaN;
  const finished = lastRun?.finished_at ? Date.parse(lastRun.finished_at) : NaN;
  const resume = Boolean(duty.session_id)
    && Number.isFinite(opened) && t - opened < SESSION_MAX_AGE_MS
    && SESSION_OK_STATUSES.includes(lastRun?.status)
    && Number.isFinite(finished) && t - finished < SESSION_RESUME_WINDOW_MS;
  return resume
    ? { id: duty.session_id, resume: true, startedAt: duty.session_started_at }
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

export const DUTY_UPDATE_FIELDS = ['title', 'goal', 'persona', 'size', 'mode', 'project', 'assignee', 'dot', 'timeout_minutes',
  'deep_size', 'deep_allow_paid', 'deep_max_per_hour'];
const DUTY_CLEARABLE_FIELDS = ['persona', 'size', 'project', 'assignee', 'dot', 'timeout_minutes', 'deep_size'];
/** Deep rounds a duty may run per hour unless it says otherwise. */
export const DEFAULT_DEEP_MAX_PER_HOUR = 4;
export const MAX_DEEP_MAX_PER_HOUR = 100;
export const DOT_UPDATE_FIELDS = ['name', 'persona', 'size', 'mode', 'rules', 'brief_at'];
const DOT_CLEARABLE_FIELDS = ['persona', 'size', 'rules', 'brief_at'];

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
  for (const key of ['persona', 'project', 'assignee', 'dot']) {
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

function validateDotField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return key === 'rules' ? '' : null;
  if (key === 'name') {
    if (!validText(value) || /[\r\n]/.test(value)) throw new Error('dot name must be a single nonempty line');
    return value.trim();
  }
  if (key === 'size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('dot size must be small, medium or large');
    return value;
  }
  if (key === 'mode') {
    if (!['read', 'write'].includes(value)) throw new Error('dot mode must be read or write');
    return value;
  }
  if (key === 'brief_at') {
    if (typeof value !== 'string' || !BRIEF_AT_RE.test(value)) throw new Error('dot brief_at must be HH:MM (24-hour local time)');
    return value;
  }
  if (key === 'rules') {
    if (typeof value !== 'string') throw new Error('dot rules must be a string');
    return value;
  }
  if (!validText(value)) throw new Error(`dot ${key} must not be empty`);
  return value;
}

export function validateDot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('dot needs an object');
  const allowed = new Set(DOT_UPDATE_FIELDS);
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined && !allowed.has(key)) throw new Error(`unknown dot field: ${key}`);
  }
  return {
    name: validateDotField('name', input.name),
    persona: input.persona !== undefined && input.persona !== null ? validateDotField('persona', input.persona) : null,
    size: input.size !== undefined && input.size !== null ? validateDotField('size', input.size) : null,
    mode: input.mode !== undefined && input.mode !== null ? validateDotField('mode', input.mode) : 'write',
    rules: input.rules !== undefined && input.rules !== null ? validateDotField('rules', input.rules) : '',
    brief_at: input.brief_at !== undefined && input.brief_at !== null ? validateDotField('brief_at', input.brief_at) : null,
  };
}

export function validateDotUpdate(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('dot update needs an object');
  const result = {};
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) continue;
    if (!DOT_UPDATE_FIELDS.includes(key)) throw new Error(`unknown dot field: ${key}`);
    result[key] = validateDotField(key, value, { nullable: DOT_CLEARABLE_FIELDS.includes(key) });
  }
  if (!Object.keys(result).length) throw new Error(`dot update needs at least one of ${DOT_UPDATE_FIELDS.join(', ')}`);
  return result;
}

export function validateDotPersona(config, dot) {
  if (!dot.persona) return;
  try { loadConfiguredPersona(config, dot.persona, { runMode: dot.mode }); }
  catch (err) { throw new Error(`dot persona '${dot.persona}': ${err.message}`); }
}

export function resolveDot(db, ref) {
  const dot = db.getDot(ref);
  if (!dot) throw new Error(`dot not found: ${ref}`);
  return dot;
}

export function dutyView(db, id) {
  const duty = db.getDuty(id);
  return duty ? { ...duty, runs: db.listDutyRuns(id, 5), messages: db.listDutyMessages(id, 5) } : null;
}

export function dotView(db, idOrName) {
  const dot = db.getDot(idOrName);
  if (!dot) return null;
  const duties = db.listDuties({ status: 'all', dotId: dot.id, role: 'responsibility' });
  const ids = duties.map((d) => d.id);
  const latestRuns = db.listLatestDutyRuns(ids);
  const waitingQuestions = db.listWaitingDutyQuestions(ids);
  const responsibilities = duties.map((d) => ({
    ...d,
    last_run: latestRuns.get(d.id) ?? null,
    waiting_question: d.awaiting_reply ? (waitingQuestions.get(d.id) ?? null) : null,
  }));
  const messages = dot.home_duty_id ? db.listDutyMessages(dot.home_duty_id, 10) : [];
  return { ...dot, responsibilities, messages, watches: db.listWatches({ dotId: dot.id }) };
}

export function buildDutyPrompt(config, duty, { persona = null, dot = null, otherDots = [], responsibilities = [], brief = false,
  memory = '', runs = [], openTasks = [], messages = [], unread = [], updates = [], wakeReasons = [], roundKind = null, now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  if (duty.role === 'home' && dot) {
    parts.push(dotFrame(dot));
    const agents = agentsSection(config);
    if (agents) parts.push(agents);
    const peers = otherDots.filter((other) => other.id !== dot.id).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 12);
    if (peers.length) {
      const directory = peers.map((other) => `- ${other.name}${other.paused_at ? ' [paused]' : ''}: ${other.status || 'no recent activity'}`.replace(/\s+/g, ' ').slice(0, 160)).join('\n');
      parts.push(`# Other dots\n\n${directory}\n\nTheir conversations are separate and are not in your context. Look at one only when the user's request needs it, with \`crewboss dot show <name>\` or \`crewboss dot messages <name> --limit 20\`. To hand work or a question to another dot, run \`crewboss dot say <name> "<text>" --author "<your name>"\`. Never copy another dot's conversation into yours.`);
    }
    if (!brief && unread.length === 0 && wakeReasons.length === 0) {
      parts.push("# Heartbeat round\n\nReview your responsibilities and the user's goals. Pick something useful to move forward: start or adjust a responsibility, launch an agent, or propose an idea. Tell the user in one short message what you are doing. Stay silent only if there is truly nothing useful.");
    }
    if (brief) {
      parts.push(`# Daily brief\n\nIt is time for your daily brief${dot.last_brief_on ? ` (last brief: ${dot.last_brief_on})` : ''}. Use the unread responsibility updates and recent runs to send ONE concise message within the 200-character rule. Mention the most relevant completed work, progress, or decision needed; omit minor details.`);
    }
    parts.push(formatDotResponsibilities(responsibilities));
    if (updates.length) parts.push(`# Unread responsibility updates (newest last)\n\n${updates.map((m) => `- ${m.at} ${m.duty_title}: ${m.text}`).join('\n')}`);
  } else {
    const top = dot ? `# Ongoing responsibility\n\nYou own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes. After a run with meaningful work or a new finding, write a short note for your dot in messages. Stay silent only when nothing happened.` : FRAME_TOP;
    const frame = dot?.rules?.trim()
      ? `${top}\n\n${MESSAGE_STYLE}\n\n${RESPONSIBILITY_NOTE}\n\n# Rules\n\n${dot.rules.trim()}\n\nFollow the rules above before applying the general approval guidance below.\n\n${FRAME_APPROVAL}`
      : `${top}\n\n${MESSAGE_STYLE}\n\n${dot ? `${RESPONSIBILITY_NOTE}\n\n` : ''}${FRAME_APPROVAL}`;
    parts.push(frame, `# Goal\n\n${duty.goal}`);
    if (dot && !persona && !duty.persona && !dot.persona) {
      const agents = agentsSection(config);
      if (agents) parts.push(agents);
    }
  }
  if (memory.trim()) parts.push(memory.trim());
  if (duty.role !== 'home' && runs.length) {
    const [latest, ...older] = runs.slice(0, 5);
    const lines = [`- ${latest.started_at} [${latest.status}]: ${clipChars(latest.summary, 1500)}`];
    if (latest.actions?.length) lines[0] += `; actions: ${clipChars(latest.actions.join('; '), 800)}`;
    for (const run of older) lines.push(`- ${run.started_at} [${run.status}]: ${clipChars(run.summary, 200)}`);
    parts.push(`# Previous runs\n\n${lines.join('\n')}\nDetails: crewboss duty show ${duty.id}`);
  }
  if (duty.digest || messages.length || unread.length) {
    const digest = clipUtf8(duty.digest ?? '', 1200);
    const { recent, fresh } = conversationLines(messages, unread, duty.role === 'home' && dot ? dot.name : 'Duty', digest);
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

export function parseDutyReport(answer, now = new Date(), { home = false } = {}) {
  const blocks = [...answer.matchAll(JSON_BLOCK_RE)];
  if (!blocks.length) throw new Error('missing fenced JSON report');
  let raw;
  try { raw = JSON.parse(blocks.at(-1)[1]); } catch (err) { throw new Error(`malformed JSON report: ${err.message}`); }
  const status = raw?.status ?? (home ? 'active' : undefined);
  if (!raw || typeof raw !== 'object' || !['active', 'done'].includes(status)) throw new Error('duty report needs status active|done');
  if (raw.actions !== undefined && !Array.isArray(raw.actions)) throw new Error('duty report needs actions array');
  if (raw.memory !== undefined && !Array.isArray(raw.memory)) throw new Error('duty report needs memory array');
  if (raw.messages !== undefined && (!Array.isArray(raw.messages) || !raw.messages.every(validText))) throw new Error('duty report needs messages array');
  if (raw.question !== undefined && !validText(raw.question)) throw new Error('duty report question must not be empty');
  if (raw.question && status === 'done') throw new Error('duty cannot be done while asking a question');
  const rawFindings = raw.findings === undefined ? [] : raw.findings;
  if (!Array.isArray(rawFindings)) throw new Error('report needs findings array');
  parseReport(`\`\`\`json\n${JSON.stringify({ status: 'ok', summary: raw.summary, findings: [] })}\n\`\`\``);
  let droppedFindings = 0;
  const findings = [];
  for (const item of rawFindings) {
    if (typeof item === 'string') {
      findings.push({ severity: 'low', title: item, evidence: '', proposal: '' });
      continue;
    }
    const candidate = item;
    try {
      parseReport(`\`\`\`json\n${JSON.stringify({ status: 'issues', summary: raw.summary, findings: [candidate] })}\n\`\`\``);
      findings.push(candidate);
    } catch { droppedFindings++; }
  }
  const actions = (raw.actions ?? []).filter(validText);
  const memory = (raw.memory ?? []).filter(validText);
  const droppedActions = (raw.actions?.length ?? 0) - actions.length;
  const droppedMemory = (raw.memory?.length ?? 0) - memory.length;
  const value = raw.next_check_in_minutes;
  let nextCheckAt;
  const warnings = [];
  if (droppedFindings) warnings.push(`dropped ${droppedFindings} invalid findings`);
  if (droppedActions) warnings.push(`dropped ${droppedActions} invalid actions`);
  if (droppedMemory) warnings.push(`dropped ${droppedMemory} invalid memory entries`);
  if (home && (value === undefined || value === null)) {
    nextCheckAt = new Date(now.getTime() + 180 * MINUTES).toISOString();
  } else if (!Number.isFinite(value) || value <= 0) {
    warnings.push(home ? 'Invalid next_check_in_minutes; leaving unscheduled.' : 'Invalid or missing next_check_in_minutes; using 24 hours.');
    nextCheckAt = home ? null : new Date(now.getTime() + DAY * MINUTES).toISOString();
  } else {
    const minutes = Math.max(15, Math.min(7 * DAY, value));
    nextCheckAt = new Date(now.getTime() + minutes * MINUTES).toISOString();
  }
  const digest = validText(raw.digest) ? Array.from(raw.digest.trim()).slice(0, 1200).join('') : undefined;
  return { ...raw, actions, memory, findings, digest, status, nextCheckAt, warning: warnings.length ? warnings.join(' ') : null };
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

export function sayToDuty(config, db, dutyId, text, {
  now = new Date().toISOString(), author = undefined, spawn = nodeSpawn, spawnDuty = undefined, env = process.env, lock = {},
} = {}) {
  const duty = db.getDuty(dutyId);
  if (!duty) throw new Error(`duty not found: ${dutyId}`);
  const message = db.sayToDuty(duty.id, validateDutyMessage(text), now, validateDutyMessageAuthor(author));
  const dotActive = !duty.dot_id || !db.getDot(duty.dot_id)?.paused_at;
  if (duty.role === 'home' && dotActive && !isLockHeld(path.join(config.logsDir, 'duties', `${duty.id}.lock`), lock)) {
    if (spawnDuty) spawnDuty(config, duty.id, false);
    else spawnDutyRun(config, duty.id, { spawn, env });
  } else if (duty.role !== 'home' && duty.status === 'active') {
    // No immediate round: the next tick picks it up, and the text reaches the prompt as a wake reason.
    db.wakeDuty(duty.id, text.trim(), now);
  }
  return message;
}

export async function deliverDutyMessages(config, db, { clock = Date.now, stderr = process.stderr,
  channelSpawn = undefined } = {}) {
  if (!config.channel) return;
  for (const message of db.undeliveredDutyMessages()) {
    try {
      const response = await runPlugin(config.channel.command, {
        op: 'send', options: config.channel.options,
        args: {
          duty: { id: message.duty_id, title: message.duty_title },
          dot: message.dot_id ? { id: message.dot_id, name: message.dot_name } : null,
          kind: message.kind, text: message.text, message_id: message.id,
        },
      }, { cwd: config.root, timeoutSeconds: config.channel.timeout_seconds,
        ...(channelSpawn ? { spawn: channelSpawn } : {}) });
      if (typeof response?.error === 'string') throw new Error(response.error);
      if (!response || !response.result || !(response.result.ref === null || typeof response.result.ref === 'string')) {
        throw new Error('invalid channel result');
      }
      db.markDutyMessageDelivered(message.id, response.result.ref, nowDate(clock).toISOString());
    } catch (err) { stderr.write(`duty ${message.duty_id}: channel warning: ${err.message}\n`); }
  }
}

/** Execute one duty. A held lock creates no run, so tick remains cheap and safe. */
export async function runDuty(config, duty, {
  store = undefined, tracker = undefined, launch = runners.launch, quota = undefined, clock = Date.now,
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false, channelSpawn = undefined, brief: forceBrief = false,
} = {}) {
  const db = store ?? openStore(config.root);
  const base = path.join(config.logsDir, 'duties');
  const release = dryRun ? null : acquireLock(path.join(base, `${duty.id}.lock`), lock);
  try {
    if (!dryRun && !release) return 0;
    // A detached home turn may have been queued just before its dot was paused.
    if (!dryRun && duty.dot_id && db.getDot(duty.dot_id)?.paused_at) return 0;
    const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: db });
    const runDir = dryRun ? null : newRunDir(path.join(base, duty.id), nowDate(clock));
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }
    const runId = dryRun ? null : db.startDutyRun(duty.id, runDir, nowDate(clock).toISOString());
    // Wake reasons go into this round's prompt and are cleared as the round starts (a dry run only reads them).
    const current = db.getDuty(duty.id) ?? duty;
    const wakeReasons = dryRun ? (current.wake_reasons ?? []) : db.takeWakeReasons(duty.id);
    const rawDot = duty.dot_id ? db.getDot(duty.dot_id) : null;
    const dot = rawDot ? { ...rawDot, watches: db.listWatches({ dotId: rawDot.id }) } : null;
    const isHome = duty.role === 'home';
    let status = 'error'; let summary = ''; let actions = []; let nextCheckAt = new Date(clock() + 60 * MINUTES).toISOString();
    let report = { findings: [] }; let body = ''; let warning = null; let unreadIds = []; let updateIds = []; let brief = false;
    try {
      const effectiveMode = isHome ? (dot?.mode ?? duty.mode) : duty.mode;
      const effectivePersonaName = isHome ? (dot?.persona ?? duty.persona) : (duty.persona ?? dot?.persona ?? null);
      const persona = effectivePersonaName ? loadConfiguredPersona(config, effectivePersonaName, { runMode: effectiveMode }) : null;
      const effectiveSize = isHome ? (dot?.size ?? duty.size) : duty.size;
      const size = effectiveSize ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      // Normal rounds never use paid models. Only a deep round of a duty with deep_allow_paid may.
      let { usable, skipped } = await selectCandidates(size, config.tiers, { allowPaid: false, quota: check });
      const plan = planRound(db, current, { wakeReasons, runId, now: nowDate(clock) });
      let deepCandidates = [];
      let deepNote = null;
      if (plan.deep) {
        const deepSel = await selectCandidates(current.deep_size, config.tiers,
          { allowPaid: current.deep_allow_paid === true, quota: check });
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
      const scopes = isHome
        ? ['global', ...(dot ? [`dot:${dot.id}`] : []), ...(effectivePersonaName ? [`persona:${effectivePersonaName}`] : [])]
        : ['global', `duty:${duty.id}`, ...(dot ? [`dot:${dot.id}`] : []), ...(effectivePersonaName ? [`persona:${effectivePersonaName}`] : []), ...(duty.project ? [`project:${duty.project}`] : [])];
      const openTasks = duty.project ? await activeTracker.openTasks(duty.project) : [];
      const unread = db.unreadDutyMessages(duty.id);
      const updates = isHome && dot ? db.unreadDotUpdates(dot.id) : [];
      const now = nowDate(clock);
      brief = Boolean(isHome && dot && (forceBrief || (unread.length === 0 && isBriefDue(dot, now))));
      let responsibilities = [];
      if (isHome && dot) {
        const owned = db.listDuties({ status: 'all', dotId: dot.id, role: 'responsibility' });
        const ownedIds = owned.map((d) => d.id);
        const latestRuns = db.listLatestDutyRuns(ownedIds);
        const briefRuns = brief ? db.listDutyRunsBatch(ownedIds, { since: dot.last_brief_on ? `${dot.last_brief_on}T00:00:00` : null, limitPerDuty: 5 }) : new Map();
        const waitingQuestions = db.listWaitingDutyQuestions(ownedIds);
        responsibilities = owned.map((d) => ({
          ...d,
          last_run: latestRuns.get(d.id) ?? null,
          recent_runs: brief ? (briefRuns.get(d.id) ?? []) : [],
          waiting_question: d.awaiting_reply ? (waitingQuestions.get(d.id) ?? null) : null,
        }));
      }
      const prompt = buildDutyPrompt(config, { ...current, mode: effectiveMode }, {
        persona, dot, otherDots: isHome && dot ? db.listDots() : [], responsibilities, brief, memory: memorySection(db, scopes, config.memoryMaxBytes),
        runs: db.listDutyRuns(duty.id, 6).filter((r) => r.id !== runId && r.finished_at).slice(0, 5), openTasks,
        messages: db.listDutyMessages(duty.id, RECENT_MESSAGE_LIMIT), unread, updates, wakeReasons, roundKind, now,
      });
      unreadIds = unread.map((m) => m.id);
      updateIds = updates.map((m) => m.id);
      const lastRun = db.listDutyRuns(duty.id, 3).find((r) => r.id !== runId && r.finished_at);
      let session = usable[0]?.tool === 'claude' ? planSession(current, lastRun, now) : null;
      if (dryRun) {
        stdout.write(`${JSON.stringify({ candidate: usable[0] ?? null, deep: deepCandidates.length > 0, deep_note: deepNote, skipped, session: session && { id: session.id, resume: session.resume }, prompt }, null, 2)}\n`);
        return 0;
      }
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), prompt);
      if (deepNote) fs.appendFileSync(path.join(runDir, 'agent.log'), `${deepNote}\n`);
      // Leave the plan on the run before launching, so a round that dies still counts against the hourly cap.
      const recordPlan = (candidate) => {
        const deepChosen = candidate ? deepCandidates.includes(candidate) : deepCandidates.length > 0;
        db.setDutyRunPlan(runId, {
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
        if (persona && usable.some((c) => c.tool === 'claude')) {
          assertCommunicationAllowed(disallowedTools, `persona '${persona.name}' disallowed_tools`);
        }
        const attempt = (candidates, sess) => runners.launchWithFallback(candidates, prompt, runDir, workDir, {
          mode: effectiveMode, allowedTools, disallowedTools, storeDir: path.dirname(storePath(config.root)), env: { CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: `duty:${duty.id}` },
          timeoutSeconds: (current.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES) * 60,
          session: sess, checkStartup: true, launcher: launch, stdout, stderr,
        });
        const failed = (r) => !r.chosen || r.error || r.proc?.returncode;
        let result;
        if (session?.resume) {
          // Resuming only makes sense on claude: no fallback to other tools on this attempt.
          result = await attempt([usable[0]], session);
          if (failed(result)) {
            const note = `Resuming session ${session.id} failed; retrying once with a new session`;
            fs.appendFileSync(path.join(runDir, 'agent.log'), `\n${note}\n`);
            stderr.write(`duty ${duty.id}: ${note}\n`);
            session = { id: randomUUID(), resume: false, startedAt: nowDate(clock).toISOString() };
            result = await attempt(usable, session);
          }
        } else {
          result = await attempt(usable, session);
        }
        // Remember the conversation only if claude ran it; any other tool leaves nothing to resume.
        if (result.chosen) {
          if (result.chosen.tool === 'claude' && session) db.setDutySession(duty.id, session.id, session.startedAt);
          else db.setDutySession(duty.id, null, null);
        }
        if (result.chosen) recordPlan(result.chosen);
        if (!result.chosen) throw new Error('all candidates failed at startup');
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const answer = fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8');
        const parsed = parseDutyReport(answer, nowDate(clock), { home: isHome });
        status = parsed.status === 'done' ? 'ok' : parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary; actions = parsed.actions; nextCheckAt = parsed.nextCheckAt; warning = parsed.warning;
        report = parsed; body = agentMarkdown(answer);
        if (parsed.status === 'done' && !isHome) status = 'done';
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
        db.recordReport({ project: duty.project, source, title: duty.title, status: runStatus, summary,
          body: body || summary, findings: output.findings });
      } catch (err) { stderr.write(`duty ${duty.id}: reporting error: ${err.message}\n`); }
    }
    const memoryScope = isHome && dot ? `dot:${dot.id}` : `duty:${duty.id}`;
    for (const note of report.memory ?? []) db.addMemory({ scope: memoryScope, text: note, author: memoryScope });
    const previous = db.listDutyRuns(duty.id, 2).find((r) => r.id !== runId);
    db.finishDutyRun(runId, { status: runStatus, summary, actions, digest: report.digest, nextCheckAt,
      readMessageIds: unreadIds, readUpdateIds: updateIds }, nowDate(clock).toISOString());
    if (brief && dot && (runStatus === 'ok' || runStatus === 'issues')) {
      db.setDotLastBrief(dot.id, localDateString(nowDate(clock)), nowDate(clock).toISOString());
    }
    const pendingReply = db.unreadDutyMessages(duty.id).length > 0;
    const outgoing = [];
    for (const message of report.messages ?? []) outgoing.push(db.addDutyMessage(duty.id, 'out', dot && !isHome ? 'update' : 'message', message, nowDate(clock).toISOString()));
    if (report.question) {
      outgoing.push(db.addDutyMessage(duty.id, 'out', 'question', report.question, nowDate(clock).toISOString()));
      if (!pendingReply) db.setDutyAwaitingReply(duty.id, true, nowDate(clock).toISOString());
    }
    if (status === 'error' && previous?.status !== 'error') {
      const latestIncoming = db.listDutyMessages(duty.id).reverse().find((message) => message.direction === 'in');
      const retryNotice = detectLanguage(latestIncoming?.text ?? duty.goal) === 'es'
        ? 'No he podido terminarlo; lo reintento en un rato.'
        : "I couldn't finish that; I'll retry shortly.";
      outgoing.push(db.addDutyMessage(duty.id, 'out', 'error', retryNotice, nowDate(clock).toISOString()));
    }
    for (const message of outgoing) {
      if (message.text.length > 300) fs.appendFileSync(path.join(runDir, 'agent.log'), `long message: ${message.text.length} chars\n`);
    }
    if (dot && !isHome && outgoing.some((message) => message.kind === 'update')) {
      const home = db.getDuty(dot.home_duty_id);
      if (home?.status === 'active') db.wakeDuty(home.id, `update from ${duty.title}`, nowDate(clock).toISOString());
    }
    if (status === 'done' && !isHome && !pendingReply) db.setDutyStatus(duty.id, 'done', nowDate(clock).toISOString());
    await deliverDutyMessages(config, db, { clock, stderr, channelSpawn });
    writeJson(path.join(runDir, 'status.json'), { status: runStatus, summary, actions,
      next_check_at: db.getDuty(duty.id).next_check_at, warning });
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
    db.reapOrphanDutyRuns(config.logsDir, options.lock ?? {});
    await deliverDutyMessages(config, db, options);
    const now = nowDate(options.clock ?? Date.now);
    const nowIso = now.toISOString();
    for (const watch of db.listWatches({ due: nowIso })) {
      if (db.getDot(watch.dot_id)?.paused_at) continue;
      await runWatch(config, db, watch, { now, stderr: options.stderr ?? process.stderr,
        ...(options.watchSpawn ? { spawnProcess: options.watchSpawn } : {}),
        ...(options.watchKill ? { kill: options.watchKill } : {}), env: options.env ?? process.env });
    }
    const dueHomes = new Map();
    for (const home of db.listDuties({ status: 'active', due: nowIso, role: 'home' })) {
      if (home.dot_id && db.getDot(home.dot_id)?.paused_at) continue;
      dueHomes.set(home.id, home);
    }
    for (const dot of db.listDots()) {
      if (!isBriefDue(dot, now) || !dot.home_duty_id || dueHomes.has(dot.home_duty_id)) continue;
      const home = db.getDuty(dot.home_duty_id);
      if (!home || home.status !== 'active') continue;
      const lastRun = db.listDutyRuns(home.id, 1)[0];
      if (lastRun && (lastRun.status === 'error' || lastRun.status === 'skipped')
        && now.getTime() - Date.parse(lastRun.started_at) < 60 * MINUTES) continue;
      dueHomes.set(home.id, home);
    }
    for (const home of dueHomes.values()) {
      if (isLockHeld(path.join(config.logsDir, 'duties', `${home.id}.lock`), options.lock ?? {})) continue;
      try {
        spawnDutyRun(config, home.id, { spawn: options.spawn, env: options.env });
      } catch (err) {
        (options.stderr ?? process.stderr).write(`duty ${home.id}: spawn warning: ${err.message}\n`);
      }
    }
    const due = db.listDuties({ status: 'active', due: nowIso, role: 'responsibility' });
    let code = 0;
    for (const duty of due) {
      if (duty.dot_id && db.getDot(duty.dot_id)?.paused_at) continue;
      const result = await runDuty(config, duty, { ...options, store: db });
      if (result) code = result;
    }
    return code;
  } finally { release?.(); if (!options.store) db.close(); }
}
