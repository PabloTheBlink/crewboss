/** Ongoing goals selected by tick and carried forward through scoped memory and run history. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, selectCandidates } from './candidates.js';
import { acquireLock } from './lock.js';
import { memorySection } from './memory.js';
import { loadConfiguredPersona } from './personas.js';
import { makeQuotaChecker } from './quota.js';
import { runPlugin } from './plugin.js';
import { newRunDir } from './rundir.js';
import { agentMarkdown, formatOpenTasks, JSON_BLOCK_RE, parseReport, publishRoutineReport } from './routines.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';
import { makeTracker } from './trackers/index.js';
import { writeJson } from './fsutil.js';

export const DUTY_STATUSES = ['active', 'paused', 'done'];
const MINUTES = 60_000;
const DAY = 24 * 60;
const RECENT_MESSAGE_LIMIT = 30;
const CONVERSATION_BYTES = 8192;
const TRUNCATED = ' [truncated]';
const FRAME = `# Ongoing duty

You own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes.
After every run in which you did something or learned something new, send ONE short message with what you did, what you found (with numbers when you have them), and what you will do next. Stay silent only when nothing happened. The user's stated preferences about how often or how much to report override this; record them in memory with a note starting PREFERENCE: and follow them.
Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory with a note starting APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.
End your answer with ONE fenced \`\`\`json block containing:
{"summary":"...","actions":["..."],"next_check_in_minutes":180,"status":"active","memory":["durable lesson or preference"],"messages":["optional message"],"question":"optional question","findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}
Use status done only when the goal is complete. Choose the shortest interval in which you can make useful progress (keep working on the next actions instead of waiting for new metrics); use long waits only when you are blocked on something that changes slowly.
Actions, memory, findings, messages, and question are optional. Omit them when empty or when there is nothing to send or ask.
`;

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

function conversationLines(messages, unread) {
  const headingBytes = Buffer.byteLength('# Conversation\n\nRecent messages:\n\nUnread user messages (newest last):\n');
  const budget = CONVERSATION_BYTES - headingBytes;
  const recent = messages.slice(-RECENT_MESSAGE_LIMIT).map((m) =>
    clipUtf8(`- #${m.id} ${m.at} ${m.direction === 'in' ? 'User' : 'Duty'} (${m.kind}): ${m.text}`, budget));
  const fresh = unread.map((m) => clipUtf8(`- #${m.id} ${m.text}`, budget));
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
    const prefix = current.match(/^- #\d+ /)?.[0] ?? '';
    const minimum = Buffer.byteLength(prefix + TRUNCATED);
    if (Buffer.byteLength(current) <= minimum) break;
    fresh[index] = clipUtf8(marker ? current : current.slice(0, -TRUNCATED.length),
      Math.max(minimum, Math.floor(Buffer.byteLength(current) / 2)));
  }
  return { recent: recent.join('\n'), fresh: fresh.join('\n') };
}

export const DUTY_UPDATE_FIELDS = ['title', 'goal', 'persona', 'size', 'mode', 'project', 'assignee'];
const DUTY_CLEARABLE_FIELDS = ['persona', 'size', 'project', 'assignee'];

function validateDutyField(key, value, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (key === 'size') {
    if (!['small', 'medium', 'large'].includes(value)) throw new Error('duty size must be small, medium or large');
    return value;
  }
  if (key === 'mode') {
    if (!['read', 'write'].includes(value)) throw new Error('duty mode must be read or write');
    return value;
  }
  if (!validText(value)) throw new Error(`duty ${key} must not be empty`);
  return value;
}

export function validateDuty(input) {
  validateDutyField('goal', input.goal);
  if (input.title !== undefined) validateDutyField('title', input.title);
  if (input.size !== undefined && input.size !== null) validateDutyField('size', input.size);
  if (input.mode !== undefined && input.mode !== null) validateDutyField('mode', input.mode);
  for (const key of ['persona', 'project', 'assignee']) {
    if (input[key] !== undefined) validateDutyField(key, input[key]);
  }
  return { ...input, title: input.title ?? input.goal.trim().slice(0, 80), size: input.size ?? null, mode: input.mode ?? 'read' };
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

export function dutyView(db, id) {
  const duty = db.getDuty(id);
  return duty ? { ...duty, runs: db.listDutyRuns(id, 5), messages: db.listDutyMessages(id, 5) } : null;
}

export function buildDutyPrompt(config, duty, { persona = null, memory = '', runs = [], openTasks = [],
  messages = [], unread = [], now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  parts.push(FRAME, `# Goal\n\n${duty.goal}`);
  if (memory.trim()) parts.push(memory.trim());
  if (runs.length) parts.push(`# Previous runs\n\n${runs.map((r) => `- ${r.started_at} [${r.status}]: ${r.summary}; actions: ${r.actions.join('; ')}`).join('\n')}`);
  if (messages.length || unread.length) {
    const { recent, fresh } = conversationLines(messages, unread);
    parts.push(`# Conversation\n\nRecent messages:\n${recent || 'None'}\n\nUnread user messages (newest last):\n${fresh || 'None'}`);
  }
  if (openTasks.length) parts.push(formatOpenTasks(openTasks).trim());
  if (duty.mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

export function parseDutyReport(answer, now = new Date()) {
  const blocks = [...answer.matchAll(JSON_BLOCK_RE)];
  if (!blocks.length) throw new Error('missing fenced JSON report');
  let raw;
  try { raw = JSON.parse(blocks.at(-1)[1]); } catch (err) { throw new Error(`malformed JSON report: ${err.message}`); }
  if (!raw || typeof raw !== 'object' || !['active', 'done'].includes(raw.status)) throw new Error('duty report needs status active|done');
  if (raw.actions !== undefined && (!Array.isArray(raw.actions) || !raw.actions.every(validText))) throw new Error('duty report needs actions array');
  if (raw.memory !== undefined && (!Array.isArray(raw.memory) || !raw.memory.every(validText))) throw new Error('duty report needs memory array');
  if (raw.messages !== undefined && (!Array.isArray(raw.messages) || !raw.messages.every(validText))) throw new Error('duty report needs messages array');
  if (raw.question !== undefined && !validText(raw.question)) throw new Error('duty report question must not be empty');
  if (raw.question && raw.status === 'done') throw new Error('duty cannot be done while asking a question');
  const findings = raw.findings === undefined ? [] : raw.findings;
  parseReport(`\`\`\`json\n${JSON.stringify({ status: findings?.length ? 'issues' : 'ok', summary: raw.summary, findings })}\n\`\`\``);
  const value = raw.next_check_in_minutes;
  const warning = !Number.isFinite(value) || value <= 0 ? 'Invalid or missing next_check_in_minutes; using 24 hours.' : null;
  const minutes = warning ? DAY : Math.max(15, Math.min(7 * DAY, value));
  return { ...raw, actions: raw.actions ?? [], memory: raw.memory ?? [], findings,
    status: raw.status, nextCheckAt: new Date(now.getTime() + minutes * MINUTES).toISOString(), warning };
}

export function validateDutyMessage(text) {
  if (!validText(text)) throw new Error('duty message must not be empty');
  if (text.length > 10_000) throw new Error('duty message is longer than 10000 characters');
  return text.trim();
}

export async function deliverDutyMessages(config, db, { clock = Date.now, stderr = process.stderr,
  channelSpawn = undefined } = {}) {
  if (!config.channel) return;
  for (const message of db.undeliveredDutyMessages()) {
    try {
      const response = await runPlugin(config.channel.command, {
        op: 'send', options: config.channel.options,
        args: { duty: { id: message.duty_id, title: message.duty_title }, kind: message.kind,
          text: message.text, message_id: message.id },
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
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false, channelSpawn = undefined,
} = {}) {
  const db = store ?? openStore(config.root);
  const base = path.join(config.logsDir, 'duties');
  const release = dryRun ? null : acquireLock(path.join(base, `${duty.id}.lock`), lock);
  try {
    if (!dryRun && !release) return 0;
    const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: db });
    const runDir = dryRun ? null : newRunDir(path.join(base, duty.id), nowDate(clock));
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }
    const runId = dryRun ? null : db.startDutyRun(duty.id, runDir, nowDate(clock).toISOString());
    let status = 'error'; let summary = ''; let actions = []; let nextCheckAt = new Date(clock() + 60 * MINUTES).toISOString();
    let report = { findings: [] }; let body = ''; let warning = null; let unreadIds = [];
    try {
      const persona = duty.persona ? loadConfiguredPersona(config, duty.persona, { runMode: duty.mode }) : null;
      const size = duty.size ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      const { usable, skipped } = await selectCandidates(size, config.tiers, { allowPaid: false, quota: check });
      const scopes = ['global', `duty:${duty.id}`, ...(duty.persona ? [`persona:${duty.persona}`] : []), ...(duty.project ? [`project:${duty.project}`] : [])];
      const openTasks = duty.project ? await activeTracker.openTasks(duty.project) : [];
      const unread = db.unreadDutyMessages(duty.id);
      const prompt = buildDutyPrompt(config, duty, { persona, memory: memorySection(db, scopes, config.memoryMaxBytes),
        runs: db.listDutyRuns(duty.id, 6).filter((r) => r.id !== runId).slice(0, 5), openTasks,
        messages: db.listDutyMessages(duty.id, RECENT_MESSAGE_LIMIT), unread, now: nowDate(clock) });
      unreadIds = unread.map((m) => m.id);
      if (dryRun) {
        stdout.write(`${JSON.stringify({ candidate: usable[0] ?? null, skipped, prompt }, null, 2)}\n`);
        return 0;
      }
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), prompt);
      if (!usable.length) {
        status = 'skipped'; summary = `No usable candidate: ${skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ')}`;
      } else {
        const result = await runners.launchWithFallback(usable, prompt, runDir, config.root, {
          mode: duty.mode, storeDir: path.dirname(storePath(config.root)), env: { CREWBOSS_CONFIG: config.path },
          timeoutSeconds: 20 * 60, checkStartup: true, launcher: launch, stdout, stderr,
        });
        if (!result.chosen) throw new Error('all candidates failed at startup');
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const answer = fs.readFileSync(path.join(runDir, 'answer.md'), 'utf8');
        const parsed = parseDutyReport(answer, nowDate(clock));
        status = parsed.status === 'done' ? 'ok' : parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary; actions = parsed.actions; nextCheckAt = parsed.nextCheckAt; warning = parsed.warning;
        report = parsed; body = agentMarkdown(answer);
        if (parsed.status === 'done') status = 'done';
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
    for (const note of report.memory ?? []) db.addMemory({ scope: `duty:${duty.id}`, text: note, author: `duty:${duty.id}` });
    const previous = db.listDutyRuns(duty.id, 2).find((r) => r.id !== runId);
    db.finishDutyRun(runId, { status: runStatus, summary, actions, nextCheckAt, readMessageIds: unreadIds }, nowDate(clock).toISOString());
    const pendingReply = db.unreadDutyMessages(duty.id).length > 0;
    for (const message of report.messages ?? []) db.addDutyMessage(duty.id, 'out', 'message', message, nowDate(clock).toISOString());
    if (report.question) {
      db.addDutyMessage(duty.id, 'out', 'question', report.question, nowDate(clock).toISOString());
      if (!pendingReply) db.setDutyAwaitingReply(duty.id, true, nowDate(clock).toISOString());
    }
    if (status === 'error' && previous?.status !== 'error') {
      db.addDutyMessage(duty.id, 'out', 'error', summary, nowDate(clock).toISOString());
    }
    if (status === 'done' && !pendingReply) db.setDutyStatus(duty.id, 'done', nowDate(clock).toISOString());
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
    await deliverDutyMessages(config, db, options);
    const due = db.listDuties({ status: 'active', due: new Date((options.clock ?? Date.now)()).toISOString() });
    let code = 0;
    for (const duty of due) {
      const result = await runDuty(config, duty, { ...options, store: db });
      if (result) code = result;
    }
    return code;
  } finally { release?.(); if (!options.store) db.close(); }
}
