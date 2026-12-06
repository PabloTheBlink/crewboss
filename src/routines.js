/** Scheduled routines: collect data, run an agent, and publish exactly one report per run. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel } from './candidates.js';
import { collectData } from './collect.js';
import { resolveTeam, sayToTeam } from './duties.js';
import {
  communicationSection, runEnv,
} from './events.js';
import { findBinary, writeJson } from './fsutil.js';
import { acquireLock } from './lock.js';
import { memorySection, routineReportScopes, routineScopes } from './memory.js';
import { makeQuotaChecker } from './quota.js';
import { JSON_BLOCK_RE, parseReport } from './report-parser.js';
import { assertRoundCommunication, beginRound, finishRound, launchRound, selectRoundCandidates, skippedReasons, writeRoundPrompt } from './round.js';
import { humanStamp, isoNow } from './rundir.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';
import { makeTracker } from './trackers/index.js';

const TASK_SEVERITIES = new Set(['critical', 'high', 'medium']);
const OK_STATUSES = new Set(['ok', 'issues', 'skipped']);
const INLINE_COLLECT_BYTES = 60_000;
const DETAILS_BYTES = 50_000;
const ERROR_TAIL_CHARS = 4000;
const LOCK_HELD = 'Skipped because the routine lock is held.';

/** The agent answer without its JSON block. */
export function agentMarkdown(answer) {
  return answer.replace(JSON_BLOCK_RE, '').trim();
}

export function formatOpenTasks(tasks) {
  if (!tasks.length) return '';
  const lines = ['\n\n# Already known open tasks (do not report again unless something got worse; reference the task id instead)'];
  for (const task of tasks) lines.push(`${task.id}: ${task.title}`);
  return `${lines.join('\n')}\n`;
}

function taskNotes(finding) {
  return `Evidence: ${finding.evidence}\n\nProposal: ${finding.proposal}`;
}

const taskKey = (project, title, assignee) => JSON.stringify([project ?? null, title, assignee]);

/** A finding's own project when valid (nonempty, no edge whitespace); otherwise the routine's. */
export function findingProject(finding, defaultProject) {
  const own = finding.project;
  return typeof own === 'string' && own !== '' && own === own.trim() ? own : defaultProject;
}

/**
 * Decide which high/medium findings need a new task. Dedup is by (project, title, assignee)
 * against open tasks and within the report. Findings matching an open task get its id.
 * `openTasks` is the open-task list of `project` (the routine's), or a Map project -> list
 * when findings may carry their own project.
 */
export function planTasks(findings, openTasks, assignee, project) {
  const byProject = openTasks instanceof Map ? openTasks : new Map([[project, openTasks]]);
  const existing = new Map();
  for (const [proj, tasks] of byProject) {
    for (const task of tasks) existing.set(taskKey(proj, task.title, task.assignee), task.id);
  }
  const pending = new Map();
  const planned = findings.map((finding) => ({ ...finding }));
  for (const finding of planned) {
    if (!TASK_SEVERITIES.has(finding.severity)) continue;
    const proj = findingProject(finding, project);
    const key = taskKey(proj, finding.title, assignee);
    if (existing.has(key)) {
      if (existing.get(key)) finding.task = existing.get(key);
    } else if (!pending.has(key)) {
      pending.set(key, {
        title: finding.title, notes: taskNotes(finding), priority: finding.severity === 'critical' ? 'high' : finding.severity,
        assignee, ...(proj !== project && { project: proj }),
      });
    }
  }
  return { findings: planned, pending: [...pending.values()] };
}

/**
 * Create the pending tasks, link them to their findings and publish the report.
 * Each finding goes to its own `project` when it carries a valid one, else the routine's;
 * open tasks are read once per distinct project. The report itself belongs to the routine's project.
 * With dryRun, only read open tasks. Resolves with {lines, findings, reference}: the lines
 * describing what was (or would be) written, the findings with task ids, and any tracker reference.
 */
export async function publishRoutineReport(tracker, routine, report, { dryRun = false, title, body, status }) {
  const { name, project, assignee } = routine;
  const openByProject = new Map();
  for (const finding of report.findings) {
    if (!TASK_SEVERITIES.has(finding.severity)) continue;
    const proj = findingProject(finding, project);
    if (!openByProject.has(proj)) openByProject.set(proj, await tracker.openTasks(proj));
  }
  const { findings, pending } = planTasks(report.findings, openByProject, assignee, project);
  const projectOf = (task) => task.project ?? project;
  const lines = [
    `report ${name}: ${title} [${status}]\nSummary: ${report.summary}\n\n${body}`,
    ...pending.map((task) => `task project ${projectOf(task)}: ${task.title} (assignee ${task.assignee})\n${task.notes}`),
  ];
  if (dryRun) return { lines, findings };
  for (const task of pending) {
    const id = await tracker.createTask(projectOf(task), task.title, task.notes, task.priority, task.assignee);
    for (const finding of findings) {
      if (TASK_SEVERITIES.has(finding.severity) && finding.title === task.title && !finding.task
          && findingProject(finding, project) === projectOf(task)) finding.task = id;
    }
  }
  const reference = await tracker.publishReport(project, name, title, status, report.summary, body, findings);
  return { lines, findings, reference };
}

function reportReference(value) {
  const ref = value && typeof value === 'object' ? value.url ?? value.ref ?? value.id : value;
  return (typeof ref === 'string' || typeof ref === 'number') && String(ref).trim() ? String(ref) : null;
}

function routineAlert(report, reference) {
  const urgent = report.findings.filter((finding) => finding.severity === 'high' || finding.severity === 'critical');
  if (!report.notify?.send && !urgent.length) return null;
  const text = report.notify?.send ? report.notify.message
    : `${report.summary} — ${urgent.length} high findings: ${urgent[0].title}…`.slice(0, 1000);
  const ref = reportReference(reference);
  return ref ? `${text}\nReport: ${ref}` : text;
}

function truncateBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
}

/** Report body: agent markdown, a notify line, and the collected data folded in <details>. */
export function reportBody(markdown, collected, notify) {
  let body = markdown.trim();
  if (notify) body += `${body ? '\n\n' : ''}Notify: send=${notify.send} — ${notify.message}`;
  if (collected) {
    body += `\n\n<details><summary>Collected data</summary>\n\n\`\`\`text\n${truncateBytes(collected, DETAILS_BYTES)}\n\`\`\`\n</details>`;
  }
  return body;
}

/** Prompt = preamble + routine prompt + open tasks + memory + communication + collected data + mode instruction. */
export function buildRoutinePrompt(config, routine, {
  openTasks = [], collected = '', collectPath = null, memory = '', communication = '',
} = {}) {
  let prompt = config.preamble.trim() ? `${config.preamble.trim()}\n\n` : '';
  prompt += fs.readFileSync(routine.promptPath ?? path.resolve(config.root, routine.prompt), 'utf8');
  prompt += formatOpenTasks(openTasks);
  if (memory.trim()) prompt += `\n\n${memory.trim()}\n`;
  if (communication.trim()) prompt += `\n\n${communication.trim()}\n`;
  let attachment = null;
  if (collected) {
    if (Buffer.byteLength(collected, 'utf8') < INLINE_COLLECT_BYTES) {
      prompt += `\n\n# Collected data\n\n${collected}`;
    } else {
      attachment = collectPath;
      prompt += `\n\n# Collected data\nRead the attached context file: ${collectPath}\n`;
    }
  }
  if (routine.mode === 'write') {
    if (config.writeInstructions.trim()) prompt += `\n\n${config.writeInstructions.trim()}`;
    prompt += '\n\nReturn the Markdown report and fenced JSON block specified above, documenting what you changed.\n';
  } else {
    prompt += '\n\nReturn the Markdown report and fenced JSON block specified above. Do not edit files or run writing commands.\n';
  }
  return { prompt, attachment };
}

function tail(file, chars) {
  try {
    return fs.readFileSync(file, 'utf8').slice(-chars);
  } catch {
    return '';
  }
}

function writeStatus(runDir, status, summary) {
  writeJson(path.join(runDir, 'status.json'), { status, summary, time: isoNow() });
}

/**
 * Candidates for a routine: its tier (never paid, filtered by quota) or its fixed
 * tool + model (binary must exist; skipped if the quota plugin says so).
 */
function startupFailureMessage(routine, candidates, skipped) {
  const reasons = skipped.map((s) => `${formatCandidateLabel(s.candidate)}: ${s.reason}`).join('; ');
  const head = 'size' in routine
    ? `All candidates in tier '${routine.size}' failed at startup`
    : `Candidate ${formatCandidateLabel(candidates[0])} failed at startup`;
  return reasons ? `${head}: ${reasons}` : head;
}

/**
 * Run one routine under its lock and publish exactly one report (ok, issues, error
 * or skipped). Candidates are filtered by quota and tried with fallback on startup
 * failure. With dryRun the agent always runs in read mode and the tracker is only read.
 * The run, and the report unless dryRun, are always kept in the local history, even
 * when publishing to the tracker fails. Resolves with 0 for ok/issues/skipped and 1 otherwise.
 */
export async function runRoutine(config, routine, options = {}) {
  const history = options.store ?? openStore(config.root);
  try {
    return await runWithHistory(config, routine, history, options);
  } finally {
    if (!options.store) history.close();
  }
}

async function runWithHistory(config, routine, history, {
  dryRun = false,
  tracker = null,
  launch = runners.launch,
  collect = collectData,
  which = findBinary,
  quota = undefined,
  clock = undefined,
  lock = {},
  stdout = process.stdout,
  stderr = process.stderr,
  spawnTeam = undefined,
} = {}) {
  const { name } = routine;
  const activeTracker = tracker ?? makeTracker(config.tracker, config.root, { store: history });
  const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
  const mode = dryRun ? 'read' : routine.mode;
  const base = path.join(config.logsDir, 'routines');
  const title = `${name} ${humanStamp()}`;
  const print = (line) => stdout.write(`${line}\n`);
  let publishedReference;

  /** Publish to the tracker, then keep the report in the local history (not on dry runs). */
  const publish = async (report, body, status, runId) => {
    let findings = report.findings;
    let published = true;
    try {
      const result = await publishRoutineReport(activeTracker, routine, report, { dryRun, title, body, status });
      findings = result.findings;
      publishedReference = result.reference;
      for (const line of result.lines) print(`${dryRun ? 'DRY RUN' : 'POSTED'} ${line}`);
    } catch (err) {
      stderr.write(`${name}: reporting error: ${err.message}\n`);
      published = false;
    }
    if (!dryRun) {
      // The local report schema stores high/medium/low; critical findings keep high task priority.
      history.recordReport({ runId, project: routine.project, source: name, title, status, summary: report.summary, body,
        findings: findings.map((finding) => finding.severity === 'critical' ? { ...finding, severity: 'high' } : finding) });
    }
    return published;
  };

  const release = acquireLock(path.join(base, `${name}.lock`), lock);
  if (!release) {
    print(`${name}: skipped: already running`);
    const { id: runId } = beginRound(history, { kind: 'routine', name, dryRun });
    const report = { status: 'skipped', summary: LOCK_HELD, findings: [] };
    const published = await publish(report, LOCK_HELD, 'skipped', runId);
    finishRound(history, runId, { status: 'skipped', summary: LOCK_HELD }, { event: true });
    return published ? 0 : 1;
  }

  try {
    const { id: runId, runDir } = beginRound(history, { kind: 'routine', name, dryRun,
      base: path.join(base, name), startedMessage: `${mode} mode${dryRun ? ' (dry run)' : ''}, project ${routine.project}` });
    let chosen = null;
    let agentExit = null;
    const agentLog = path.join(runDir, 'agent.log');
    const answerPath = path.join(runDir, 'answer.md');
    const collectPath = path.join(runDir, 'collect.txt');
    fs.writeFileSync(agentLog, '', 'utf8');
    let status = 'error';
    let summary = 'unknown error';
    let report = null;
    let markdown = '';
    let collected = '';

    try {
      const { usable: candidates, skipped } = await selectRoundCandidates(config, {
        tier: routine.size, fixed: 'size' in routine ? null : { tool: routine.tool, model: routine.model,
          ...(routine.effort ? { effort: routine.effort } : {}) }, quota: check, which, allowPaid: false,
      });
      const reasons = skippedReasons(skipped);
      const skipReason = candidates.length ? null : 'size' in routine
        ? `Skipped because no candidate is usable${reasons ? `: ${reasons}` : ''}`
        : `Skipped because of ${skipped[0].reason}`;
      if (skipReason) {
        status = 'skipped';
        summary = skipReason;
      } else {
        if (routine.collect) {
          const timeout = (routine.collect_timeout_minutes ?? 10) * 60;
          collected = await collect(routine.collect, timeout, {
            cwd: config.root,
            env: routine.modDir ? { ...process.env, CREWBOSS_MOD_DIR: routine.modDir } : process.env,
          });
          fs.writeFileSync(collectPath, collected, 'utf8');
        }
        assertRoundCommunication(candidates, routine.disallowed_tools ?? [], `routine '${name}' disallowed_tools`);
        const openTasks = await activeTracker.openTasks(routine.project);
        const memory = memorySection(history, routineScopes(routine), config.memoryMaxBytes);
        const communication = communicationSection(config.preamble, { claude: candidates[0]?.tool === 'claude' });
        const { prompt, attachment } = buildRoutinePrompt(config, { ...routine, mode }, {
          openTasks, collected, collectPath, memory, communication,
        });
        writeRoundPrompt(runDir, prompt);

        const result = await launchRound({ candidates, prompt, runDir, workDir: config.root,
          startupFailure: (failed) => startupFailureMessage(routine, candidates, failed), options: {
          mode,
          storeDir: path.dirname(storePath(config.root)),
          attachment,
          allowedTools: routine.allowed_tools,
          disallowedTools: routine.disallowed_tools,
          env: runEnv(runId, config),
          timeoutSeconds: routine.timeout_minutes * 60,
          checkStartup: true,
          launcher: launch,
          clock,
          stdout,
          stderr,
        } });
        chosen = result.chosen;
        if (result.error) throw result.error;
        agentExit = result.proc.returncode;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}; log: ${tail(agentLog, 1200)}`);
        const answer = result.answer;
        try {
          report = parseReport(answer, { memoryScopes: routineReportScopes(routine) });
          if (report.warning) fs.appendFileSync(agentLog, `\nWarning: ${report.warning}\n`);
        } catch (err) {
          throw new Error(`${err.message}; raw tail: ${answer.slice(-1500)}`);
        }
        status = report.status;
        summary = report.summary;
        markdown = agentMarkdown(answer);
      }
    } catch (err) {
      report = null;
      summary = String(err.message).slice(0, 1800);
    }

    writeStatus(runDir, status, summary);
    let body;
    if (report === null) {
      let tails = '';
      for (const file of [agentLog, answerPath, collectPath]) {
        if (fs.existsSync(file)) tails += `\n\n--- ${path.basename(file)} tail ---\n${tail(file, ERROR_TAIL_CHARS)}`;
      }
      report = { status, summary, findings: [] };
      body = `${status[0].toUpperCase()}${status.slice(1)}: ${summary}${tails}`;
    } else {
      body = reportBody(markdown, collected, report.notify);
    }
    const published = await publish(report, body, status, runId);
    if (!dryRun && routine.team && status !== 'error' && status !== 'skipped') {
      const alert = routineAlert(report, publishedReference);
      if (alert !== null) {
        try {
          const team = resolveTeam(history, routine.team);
          sayToTeam(config, history, team.id, alert, { author: `routine ${name}`.slice(0, 80), spawnTeam });
        } catch (err) {
          const warning = `${name}: team alert warning: ${err.message}\n`;
          stderr.write(warning);
          fs.appendFileSync(agentLog, warning, 'utf8');
        }
      }
    }
    for (const note of report.memory ?? []) {
      if (dryRun) print(`DRY RUN memory [${note.scope}] ${note.text}`);
      else history.addMemory({ scope: note.scope, text: note.text, author: `routine:${name}` });
    }
    finishRound(history, runId, { status, summary, tool: chosen?.tool ?? null, model: chosen?.model ?? null, exitCode: agentExit },
      { event: true, answerPath: fs.existsSync(answerPath) ? answerPath : null });
    if (!published) return 1;
    print(`${name}: ${status}: ${summary} (${runDir})`);
    return OK_STATUSES.has(status) ? 0 : 1;
  } finally {
    release();
  }
}

/** One line per routine: name, on/off, model choice, schedule, last run time and status. */
export function listRoutines(config, { stdout = process.stdout, json = false } = {}) {
  const rows = [];
  if (config.tasks?.stale_after_days !== undefined) {
    if (!json) stdout.write(`tidy             on  task tidy  *-*-* 07:00:00  -  -\n`);
  }
  for (const routine of config.routines) {
    const base = path.join(config.logsDir, 'routines', routine.name);
    let last = {};
    if (fs.existsSync(base)) {
      const runs = fs.readdirSync(base).filter((dir) => fs.existsSync(path.join(base, dir, 'status.json'))).sort().reverse();
      if (runs.length) last = JSON.parse(fs.readFileSync(path.join(base, runs[0], 'status.json'), 'utf8'));
    }
    const choice = 'size' in routine ? `size=${routine.size}` : `tool=${routine.tool} model=${routine.model}`;
    rows.push({ name: routine.name, enabled: routine.enabled, choice, mod: routine.mod ?? null,
      team: routine.team ?? null, schedule: routine.schedule, last: last.time ?? null, status: last.status ?? null });
    if (!json) stdout.write(`${routine.name.padEnd(16)} ${(routine.enabled ? 'on' : 'off').padEnd(3)} ${choice}  ${routine.mod ? `mod=${routine.mod}  ` : ''}`
      + `${routine.team ? `team=${routine.team}  ` : ''}${routine.schedule}  ${last.time ?? '-'}  ${last.status ?? '-'}\n`);
  }
  if (json) stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
}
