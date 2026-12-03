/** Ongoing goals selected by tick and carried forward through scoped memory and run history. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, selectCandidates } from './candidates.js';
import { acquireLock } from './lock.js';
import { memorySection } from './memory.js';
import { loadConfiguredPersona } from './personas.js';
import { makeQuotaChecker } from './quota.js';
import { newRunDir } from './rundir.js';
import { agentMarkdown, formatOpenTasks, JSON_BLOCK_RE, parseReport, publishRoutineReport } from './routines.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';
import { makeTracker } from './trackers/index.js';
import { writeJson } from './fsutil.js';

export const DUTY_STATUSES = ['active', 'paused', 'done'];
const MINUTES = 60_000;
const DAY = 24 * 60;
const FRAME = `# Ongoing duty

You own this goal over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes.
End your answer with ONE fenced \`\`\`json block containing:
{"summary":"...","actions":["..."],"next_check_in_minutes":1440,"status":"active","memory":["durable lesson or preference"],"findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}
Use status done only when the goal is complete. Choose when to check again based on what you expect to change.
`;

function nowDate(clock) { return new Date(clock()); }
function validText(value) { return typeof value === 'string' && value.trim() !== ''; }

export function validateDuty(input) {
  if (!validText(input.goal)) throw new Error('duty goal must not be empty');
  if (input.title !== undefined && !validText(input.title)) throw new Error('duty title must not be empty');
  if (!['small', 'medium', 'large'].includes(input.size ?? 'medium')) throw new Error('duty size must be small, medium or large');
  if (!['read', 'write'].includes(input.mode ?? 'read')) throw new Error('duty mode must be read or write');
  for (const key of ['persona', 'project', 'assignee']) {
    if (input[key] !== undefined && !validText(input[key])) throw new Error(`duty ${key} must not be empty`);
  }
  return { ...input, title: input.title ?? input.goal.trim().slice(0, 80), size: input.size ?? null, mode: input.mode ?? 'read' };
}

export function validateDutyPersona(config, duty) {
  if (!duty.persona) return;
  try { loadConfiguredPersona(config, duty.persona, { runMode: duty.mode }); }
  catch (err) { throw new Error(`duty persona '${duty.persona}': ${err.message}`); }
}

export function dutyView(db, id) {
  const duty = db.getDuty(id);
  return duty ? { ...duty, runs: db.listDutyRuns(id, 5) } : null;
}

export function buildDutyPrompt(config, duty, { persona = null, memory = '', runs = [], openTasks = [], now = new Date() } = {}) {
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  parts.push(FRAME, `# Goal\n\n${duty.goal}`);
  if (memory.trim()) parts.push(memory.trim());
  if (runs.length) parts.push(`# Previous runs\n\n${runs.map((r) => `- ${r.started_at} [${r.status}]: ${r.summary}; actions: ${r.actions.join('; ')}`).join('\n')}`);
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
  if (!Array.isArray(raw.actions) || !raw.actions.every(validText)) throw new Error('duty report needs actions array');
  if (!Array.isArray(raw.memory) || !raw.memory.every(validText)) throw new Error('duty report needs memory array');
  const findings = raw.findings;
  parseReport(`\`\`\`json\n${JSON.stringify({ status: findings?.length ? 'issues' : 'ok', summary: raw.summary, findings })}\n\`\`\``);
  const value = raw.next_check_in_minutes;
  const warning = !Number.isFinite(value) || value <= 0 ? 'Invalid or missing next_check_in_minutes; using 24 hours.' : null;
  const minutes = warning ? DAY : Math.max(15, Math.min(7 * DAY, value));
  return { ...raw, status: raw.status, nextCheckAt: new Date(now.getTime() + minutes * MINUTES).toISOString(), warning };
}

/** Execute one duty. A held lock creates no run, so tick remains cheap and safe. */
export async function runDuty(config, duty, {
  store = undefined, tracker = undefined, launch = runners.launch, quota = undefined, clock = Date.now,
  lock = {}, stdout = process.stdout, stderr = process.stderr, dryRun = false,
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
    let report = { findings: [] }; let body = ''; let warning = null;
    try {
      const persona = duty.persona ? loadConfiguredPersona(config, duty.persona, { runMode: duty.mode }) : null;
      const size = duty.size ?? persona?.size ?? 'medium';
      const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
      const { usable, skipped } = await selectCandidates(size, config.tiers, { allowPaid: false, quota: check });
      const scopes = ['global', `duty:${duty.id}`, ...(duty.persona ? [`persona:${duty.persona}`] : []), ...(duty.project ? [`project:${duty.project}`] : [])];
      const openTasks = duty.project ? await activeTracker.openTasks(duty.project) : [];
      const prompt = buildDutyPrompt(config, duty, { persona, memory: memorySection(db, scopes, config.memoryMaxBytes),
        runs: db.listDutyRuns(duty.id, 6).filter((r) => r.id !== runId).slice(0, 5), openTasks, now: nowDate(clock) });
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
    db.finishDutyRun(runId, { status: runStatus, summary, actions, nextCheckAt }, nowDate(clock).toISOString());
    if (status === 'done') db.setDutyStatus(duty.id, 'done', nowDate(clock).toISOString());
    writeJson(path.join(runDir, 'status.json'), { status: runStatus, summary, actions, next_check_at: nextCheckAt, warning });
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
    const due = db.listDuties({ status: 'active', due: new Date((options.clock ?? Date.now)()).toISOString() });
    let code = 0;
    for (const duty of due) {
      const result = await runDuty(config, duty, { ...options, store: db });
      if (result) code = result;
    }
    return code;
  } finally { release?.(); if (!options.store) db.close(); }
}
