/** Single round pipeline shared by agent runs, recurring tasks, member shifts, and team rounds. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel } from './candidates.js';
import { collectData } from './collect.js';
import {
  assertCommunicationAllowed, communicationSection, detectLanguage, recordFinished, recordStarted,
} from './events.js';
import { findBinary, isDir, writeJson } from './fsutil.js';
import { acquireLock } from './lock.js';
import { memorySection, taskMemoryScopes, taskReportScopes } from './memory.js';
import { withMemoryStore } from './memory-store.js';
import { loadConfiguredPersona } from './personas.js';
import {
  buildMemberPrompt, buildTaskPrompt, buildTeamPrompt, compareMemberTasks, isBriefDue,
  localDateString, RECENT_MESSAGE_LIMIT, selectMemberTask,
} from './prompts.js';
import { makeQuotaChecker } from './quota.js';
import {
  computeNextCheckAt, DEFAULT_ROUND_TIMEOUT_MINUTES, planRound, planSession,
} from './recurring.js';
import { parseReport } from './report-parser.js';
import { agentMarkdown, publishTaskReport, reportBody, taskAlert } from './reports.js';
import { humanStamp, newRunDir } from './rundir.js';
import * as runners from './runners/index.js';
import { approvalPromptSection, mergeApprovalPatterns } from './runners/patterns.js';
import { isRecurringTask, openStore, storePath } from './store.js';
import { flushOutbox, syncExtensionNames } from './sync/index.js';
import { computeCostUsd } from './usage.js';

const MINUTES = 60_000;
const ERROR_TAIL_CHARS = 4000;

/** Session continuity windows from policy, in ms, falling back to recurring.js's own defaults. */
function sessionWindows(config) {
  const policy = config.policy ?? {};
  return {
    ...(policy.sessionResumeWindowMinutes !== undefined ? { resumeWindowMs: policy.sessionResumeWindowMinutes * MINUTES } : {}),
    ...(policy.sessionMaxAgeMinutes !== undefined ? { maxAgeMs: policy.sessionMaxAgeMinutes * MINUTES } : {}),
  };
}

export async function selectRoundCandidates(config, { tier = null, forced = null, fixed = null,
  allowPaid = false, quota = null, which = findBinary, warn = () => {} } = {}) {
  if (fixed) {
    if (!which(fixed.tool)) throw new Error(`Required binary '${fixed.tool}' not found in PATH: ${process.env.PATH ?? ''}`);
    const candidate = { ...fixed, paid: false };
    const reason = await quotaReasonSafe(quota, candidate);
    return { usable: reason ? [] : [candidate], skipped: reason ? [{ candidate, reason }] : [] };
  }
  const { selectCandidates } = await import('./candidates.js');
  return selectCandidates(tier, config.tiers, { allowPaid, forced, quota, warn });
}

async function quotaReasonSafe(quota, candidate) {
  const { quotaReason } = await import('./quota.js');
  return quotaReason(quota, candidate);
}

export function beginRound(store, { kind, name, base = null, when = undefined,
  runId = null, startedMessage = null, ...fields }) {
  const runDir = base ? newRunDir(base, when) : null;
  const id = runId === null ? store.startRun({ kind, name, logDir: runDir, ...fields })
    : store.claimAgentRun(runId, name, { logDir: runDir, ...fields });
  if (startedMessage !== null) recordStarted(store, id, startedMessage);
  return { id, runDir };
}

export function writeRoundPrompt(runDir, prompt) {
  fs.writeFileSync(path.join(runDir, 'prompt.txt'), prompt, 'utf8');
}

export function assertRoundCommunication(candidates, disallowedTools = [], where = '') {
  if (candidates.some((candidate) => candidate.tool === 'claude')) assertCommunicationAllowed(disallowedTools, where);
}

export async function launchRound({ candidates, prompt, runDir, workDir, options = {},
  startupFailure = null }) {
  const result = await runners.launchWithFallback(candidates, prompt, runDir, workDir, options);
  if (!result.chosen && startupFailure) throw new Error(startupFailure(result.skipped));
  const answerPath = path.join(runDir, 'answer.md');
  return { ...result, answerPath, answer: fs.existsSync(answerPath) ? fs.readFileSync(answerPath, 'utf8') : '' };
}

export function finishRound(store, id, fields, { answerPath = null, event = false } = {}) {
  const updated = store.finishRun(id, fields);
  if (event && updated !== false) recordFinished(store, id, { answerPath });
}

export function skippedReasons(skipped) {
  return skipped.map((item) => `${formatCandidateLabel(item.candidate)}: ${item.reason}`).join('; ');
}

function recordSkippedCandidates(runDir, skipped, label = 'candidate') {
  if (!runDir || !skipped.length) return;
  const lines = skipped.map(({ candidate, reason }) =>
    `Skipped ${label}: tool=${candidate.tool} model=${candidate.model}${candidate.effort ? ` effort=${candidate.effort}` : ''}; reason=${reason}`);
  fs.appendFileSync(path.join(runDir, 'agent.log'), `${lines.join('\n')}\n`);
}

function tail(file, chars) {
  try { return fs.readFileSync(file, 'utf8').slice(-chars); }
  catch { return ''; }
}

function hasDirectUserMessage(db, unread) {
  return unread.some((message) => message.kind === 'message' && message.origin === 'user');
}

function extractRunMetrics(result, config) {
  const chosen = result?.chosen ?? null;
  const proc = result?.proc ?? null;
  const usage = proc?.usage ?? null;
  const actualModel = proc?.actualModel ?? null;
  const costUsd = computeCostUsd({
    tool: chosen?.tool ?? null,
    model: chosen?.model ?? null,
    actualModel,
    usage,
    cliCostUsd: proc?.costUsd ?? null,
    prices: config?.prices ?? null,
  });
  return {
    sessionId: result?.sessionId ?? proc?.sessionId ?? null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cachedTokens: usage?.cachedTokens ?? null,
    costUsd,
    actualModel,
  };
}

function appendInstructionApprovalPrompt(prompt, usable, approval = [], preamble = '') {
  if (!approval?.length) return prompt;
  const needsInstruction = usable.some((c) => runners.runnerCapabilities(c.tool).approvals === 'instruction');
  if (!needsInstruction) return prompt;
  const section = approvalPromptSection(approval, preamble);
  return section ? `${prompt.trimEnd()}\n\n${section}` : prompt;
}

async function launchWithSession({
  db = null, runId = null,
  usable, prompt, runDir, workDir, mode, attachment, allowedTools, disallowedTools, approval = [], notify = null,
  config, env, timeoutSeconds, checkStartup, session, setSession, launch,
  stdout, stderr, runnerClock, nowMs, ownerLabel,
}) {
  const shouldStop = () => {
    if (!db || runId == null) return false;
    const row = db.getRun(runId);
    return !row || row.status !== 'running' || row.summary === 'stopped by user' || row.pid !== db.pid;
  };
  const attempt = (candidates, sess) => launchRound({
    candidates,
    prompt,
    runDir,
    workDir,
    options: {
      mode,
      attachment,
      allowedTools,
      disallowedTools,
      approval,
      notify,
      storeDir: path.dirname(storePath(config.root)),
      configPath: config.path,
      env,
      timeoutSeconds,
      session: sess,
      onCandidateStart: (candidate, candidateSession) => {
        if (db && runId != null) {
          db.setRunExecution(runId, {
            tool: candidate.tool,
            model: candidate.model,
            ...(candidateSession?.id ? { sessionId: candidateSession.id } : {}),
          });
        }
      },
      onSessionId: (sid) => {
        if (db && runId != null && sid) db.setRunSession(runId, sid);
      },
      onSpawn: (pgid) => {
        if (db && runId != null && pgid) db.setRunPgid(runId, pgid);
      },
      shouldStop,
      checkStartup,
      launcher: launch,
      clock: runnerClock,
      stdout,
      stderr,
    },
  });
  const failed = (r) => !r.chosen || r.error || r.proc?.returncode;
  let activeSession = session ?? null;
  let result;
  if (activeSession?.resume) {
    // Resuming only makes sense on the candidate whose runner owns the session: no fallback on this attempt.
    const resumeTarget = (activeSession.tool ? usable.find((c) => c.tool === activeSession.tool) : null) ?? usable[0];
    result = await attempt([resumeTarget], activeSession);
    if (failed(result) && !result.proc?.signal && !shouldStop()) {
      const note = `Resuming session ${activeSession.id} failed; retrying once with a new session`;
      fs.appendFileSync(path.join(runDir, 'agent.log'), `\n${note}\n`);
      stderr.write(`${ownerLabel}: ${note}\n`);
      const firstCaps = usable[0] ? runners.runnerCapabilities(usable[0].tool) : null;
      activeSession = firstCaps?.resume
        ? { id: firstCaps.clientSessionId ? randomUUID() : null, resume: false, startedAt: new Date(nowMs()).toISOString(), tool: usable[0].tool }
        : null;
      result = await attempt(usable, activeSession);
    }
  } else {
    result = await attempt(usable, activeSession);
  }
  const chosenCaps = result.chosen ? runners.runnerCapabilities(result.chosen.tool) : null;
  const capturedSessionId = chosenCaps?.resume
    ? (result.proc?.sessionId ?? (chosenCaps.clientSessionId ? activeSession?.id ?? null : null))
    : null;
  if (setSession && result.chosen) {
    if (chosenCaps?.resume && capturedSessionId) {
      setSession(capturedSessionId, activeSession?.startedAt ?? new Date(nowMs()).toISOString());
    } else {
      setSession(null, null);
    }
  }
  return { ...result, sessionId: capturedSessionId };
}

/**
 * Route outgoing messages, questions, and error notices for task, member, and team rounds:
 * - non-lead team member -> lead's mailbox as `in`/`update`, waking the team
 * - team lead (or team round) -> team thread, or coordinator lead's inbox when configured
 * - automatic retry notices -> internal update and optional ops lead inbox
 * - standalone member (no team) -> owner's own mailbox (`task` or `member`)
 */
function routeOutgoingMessages(db, target, {
  messages = [], question = null, status, previousStatus, endedIso, runDir, messageMaxChars = 200, policy = {},
  isBrief = false,
}) {
  const { kind, ownerId, title, member, team, lead, languageHint, userReply = false } = target;
  const isNonLead = Boolean(team && member && !member.lead && lead);
  const isLead = Boolean(team && member?.lead);
  const outgoing = [];
  const normalizeQuestion = (text) => String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
  const duplicateQuestion = (ownerKind, ownerId, text) => {
    const fingerprint = normalizeQuestion(text);
    if (!fingerprint) return null;
    const atMs = Date.parse(endedIso);
    const since = new Date(atMs - 24 * 60 * 60_000).toISOString();
    const pending = db.listPendingUserQuestions(ownerKind, ownerId, { since });
    if (pending.some((message) => normalizeQuestion(message.text) === fingerprint)) return 'pending within 24 hours';
    const minuteStart = new Date(Math.floor(atMs / 60_000) * 60_000).toISOString();
    const minuteEnd = new Date(Math.floor(atMs / 60_000) * 60_000 + 60_000).toISOString();
    if (db.listQuestionsInMinute(ownerKind, ownerId, minuteStart, minuteEnd)
      .some((message) => normalizeQuestion(message.text) === fingerprint)) return 'already sent in the same minute';
    return null;
  };

  const routedLead = (name) => {
    const destination = db.getTeam(name);
    const recipient = destination && db.getTeamLead(destination.id);
    if (!recipient) throw new Error(`policy team '${name}' must exist and have a lead`);
    return { destination, recipient };
  };
  const toLead = (name, text, messageKind) => {
    const { destination, recipient } = routedLead(name);
    db.deliver('member', recipient.id, { direction: 'in', kind: messageKind, text, author: team?.name ?? member?.name ?? title, at: endedIso });
    db.deliver('team', destination.id, { direction: 'in', kind: 'wake', text: `${messageKind} from ${team?.name ?? title}`, at: endedIso });
  };
  const teamOutgoing = (text, messageKind, author = null) => {
    if (policy.coordinatorTeam && team.id !== db.getTeam(policy.coordinatorTeam)?.id && !userReply) {
      outgoing.push(db.deliver('team', team.id, { direction: 'out', kind: 'update', text, author, at: endedIso }));
      toLead(policy.coordinatorTeam, `${team.name}: ${text}`, messageKind === 'question' ? 'question' : 'update');
      return;
    }
    if (messageKind === 'question') {
      const duplicate = duplicateQuestion('team', team.id, text);
      if (duplicate) {
        db.deliver('team', team.id, {
          direction: 'out', kind: 'update',
          text: `Question kept internal because it was suppressed (${duplicate}): ${text}`,
          author, origin: 'agent', at: endedIso, readAt: endedIso,
        });
        fs.appendFileSync(path.join(runDir, 'agent.log'), `Warning: suppressed duplicate user question (${duplicate}): ${text}\n`);
        return;
      }
    }
    const proactive = messageKind === 'message' && !userReply && Boolean(policy.coordinatorTeam) &&
      team.id === db.getTeam(policy.coordinatorTeam)?.id;
    outgoing.push(db.deliver('team', team.id, { direction: 'out', kind: messageKind, text, author, origin: 'agent', at: endedIso,
      proactive, proactiveCap: isBrief ? null : policy.maxProactiveUserMessagesPerDay, proactiveDay: localDateString(new Date(endedIso)) }));
  };
  const retryError = (text, author = null) => {
    outgoing.push(db.deliver(team ? 'team' : kind === 'task' ? 'task' : 'member',
      team?.id ?? ownerId, { direction: 'out', kind: 'update', text, author, at: endedIso }));
    if (policy.opsTeam) toLead(policy.opsTeam, `${team?.name ?? title}: ${text}`, 'update');
  };

  if (kind === 'team') {
    for (const text of messages) {
      teamOutgoing(text, 'message');
    }
    if (question) {
      teamOutgoing(question, 'question');
    }
    if (status === 'error' && previousStatus !== 'error') {
      const latestIn = db.listMessages('team', team.id, { conversationOnly: true }).reverse().find((m) => m.direction === 'in');
      const retryNotice = detectLanguage(latestIn?.text ?? languageHint) === 'es'
        ? 'No he podido terminarlo; lo reintento en un rato.'
        : "I couldn't finish that; I'll retry shortly.";
      retryError(retryNotice);
    }
  } else if (kind === 'member') {
    if (isLead) {
      for (const text of messages) {
        teamOutgoing(text, 'message', member.name);
      }
      if (question) {
        teamOutgoing(question, 'question', member.name);
      }
    } else if (isNonLead) {
      for (const text of messages) {
        outgoing.push(db.deliver('member', member.id, { direction: 'out', kind: 'update', text, at: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text, author: member.name, at: endedIso });
      }
      if (question) {
        outgoing.push(db.deliver('member', member.id, { direction: 'out', kind: 'question', text: question, at: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text: `Question: ${question}`, author: member.name, at: endedIso });
      }
      if (outgoing.length) {
        db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: `update from ${member.name}`, at: endedIso });
      }
    } else {
      for (const text of messages) {
        outgoing.push(db.deliver('member', member.id, { direction: 'out', kind: 'message', text, at: endedIso }));
      }
      if (question) {
        outgoing.push(db.deliver('member', member.id, { direction: 'out', kind: 'question', text: question, at: endedIso }));
      }
    }
  } else if (kind === 'task') {
    if (isLead) {
      for (const text of messages) {
        db.deliver('task', ownerId, { direction: 'out', kind: 'message', text, author: member.name, at: endedIso, readAt: endedIso });
        teamOutgoing(text, 'message', member.name);
      }
      if (question) {
        db.deliver('task', ownerId, { direction: 'out', kind: 'question', text: question, author: member.name, at: endedIso, readAt: endedIso });
        teamOutgoing(question, 'question', member.name);
      }
    } else if (isNonLead) {
      for (const text of messages) {
        outgoing.push(db.deliver('task', ownerId, { direction: 'out', kind: 'update', text, at: endedIso, readAt: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text: `${title}: ${text}`, author: member.name, at: endedIso });
      }
      if (question) {
        outgoing.push(db.deliver('task', ownerId, { direction: 'out', kind: 'question', text: question, at: endedIso, readAt: endedIso }));
        db.deliver('member', lead.id, { direction: 'in', kind: 'update', text: `${title} question: ${question}`, author: member.name, at: endedIso });
      }
      if (outgoing.length) {
        db.deliver('team', team.id, { direction: 'in', kind: 'wake', text: `update from ${title}`, at: endedIso });
      }
    } else {
      for (const text of messages) {
        outgoing.push(db.deliver('task', ownerId, { direction: 'out', kind: 'message', text, at: endedIso }));
      }
      if (question) {
        outgoing.push(db.deliver('task', ownerId, { direction: 'out', kind: 'question', text: question, at: endedIso }));
      }
    }

    if (status === 'error' && previousStatus !== 'error') {
      const latestIn = db.listMessages('task', ownerId, { conversationOnly: true }).reverse().find((m) => m.direction === 'in');
      const retryNotice = detectLanguage(latestIn?.text ?? languageHint) === 'es'
        ? 'No he podido terminarlo; lo reintento en un rato.'
        : "I couldn't finish that; I'll retry shortly.";
      if (isLead) {
        db.deliver('task', ownerId, { direction: 'out', kind: 'update', text: retryNotice, at: endedIso, readAt: endedIso });
        retryError(`${title}: ${retryNotice}`, member.name);
      } else if (isNonLead) {
        db.deliver('task', ownerId, { direction: 'out', kind: 'update', text: retryNotice, at: endedIso, readAt: endedIso });
        retryError(`${title}: ${retryNotice}`, member.name);
      } else {
        retryError(retryNotice);
      }
    }
  }

  for (const message of outgoing) {
    if (message.text.length > messageMaxChars) {
      fs.appendFileSync(path.join(runDir, 'agent.log'), `long message: ${message.text.length} chars\n`);
    }
  }
  return outgoing;
}

/**
 * The single round pipeline shared by agent runs, recurring-task rounds, member shifts, and team rounds.
 * Owns: locking, candidate selection (tier/forced/fixed/deep/quota/paid), run dir, prompt.txt,
 * communication permission check, launch with fallback & session resume, answer reading, shared report
 * parsing, memory notes, findings -> store tasks + report + best-effort sync outbox flush, run recording,
 * outgoing message routing and error streak notices.
 */
export async function executeRound(config, spec, options = {}) {
  const {
    store = undefined,
    syncExtensions = undefined,
    syncSpawn = undefined,
    syncKill = undefined,
    launch = runners.launch,
    collect = collectData,
    which = findBinary,
    quota = undefined,
    clock = undefined,
    runnerClock = undefined,
    lock = {},
    dryRun = false,
    stdout = process.stdout,
    stderr = process.stderr,
  } = options;

  const nowMs = typeof clock === 'function' ? clock : Date.now;
  const db = withMemoryStore(store ?? openStore(config.root), config);
  const release = !dryRun && spec.lockPath ? acquireLock(spec.lockPath, lock) : null;
  let terminatedSignal = null;
  const onSigInt = () => { terminatedSignal = terminatedSignal ?? 'SIGINT'; };
  const onSigTerm = () => { terminatedSignal = terminatedSignal ?? 'SIGTERM'; };
  if (!dryRun) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  try {
    if (!dryRun && spec.lockPath && !release) return 0;

    // 1. Candidate selection (tier / forced / fixed, quota, paid filter, plus optional deep escalation).
    const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
    const isAgent = spec.kind === 'agent';

    if (isAgent) {
      // Agent path: select candidates first, create run (including dryRun), no structured JSON parse.
      const { usable, skipped } = await selectRoundCandidates(config, {
        tier: spec.selection.tier,
        forced: spec.selection.forced ?? null,
        fixed: spec.selection.fixed ?? null,
        allowPaid: spec.selection.allowPaid ?? false,
        quota: check,
        which,
        warn: (message) => stderr.write(`${message}\n`),
      });
      if (!usable.length) {
        const { id, runDir } = beginRound(db, {
          kind: 'agent', name: spec.name, memberId: spec.ownerIds?.memberId ?? null,
          base: spec.logBase, runId: spec.runId ?? null, dryRun, workDir: spec.workDir,
          notify: spec.notify ?? null, preflightRequired: spec.preflightRequired ?? false,
        });
        recordSkippedCandidates(runDir, skipped);
        finishRound(db, id, {
          status: 'skipped', exitCode: 1, summary: `No usable agent candidate: ${skippedReasons(skipped)}`,
        }, { event: true });
        spec.onNoCandidates?.(skipped, stderr);
        return 1;
      }

      let id;
      let runDir;
      if (spec.steer && spec.runId != null) {
        const existing = db.claimSteerRun(spec.runId);
        id = existing.id;
        runDir = existing.log_dir || newRunDir(spec.logBase);
        if (!fs.existsSync(runDir)) fs.mkdirSync(runDir, { recursive: true });
      } else {
        ({ id, runDir } = beginRound(db, {
          kind: 'agent', name: spec.name, memberId: spec.ownerIds?.memberId ?? null,
          base: spec.logBase, runId: spec.runId ?? null, dryRun, workDir: spec.workDir,
          notify: spec.notify ?? null, preflightRequired: spec.preflightRequired ?? false,
        }));
      }
      recordSkippedCandidates(runDir, skipped);
      const prepared = await spec.prepare({ db, runId: id, runDir, usable, skipped, now: new Date(nowMs()) });
      const { attachment = null, session: preparedSession = undefined } = prepared;
      const prompt = appendInstructionApprovalPrompt(prepared.prompt, usable, spec.approval ?? [], config.preamble);
      try {
        assertRoundCommunication(usable, spec.disallowedTools ?? [], spec.toolsWhere ?? '');
        if (!spec.steer) writeRoundPrompt(runDir, prompt);
      } catch (err) {
        finishRound(db, id, { status: 'error', exitCode: 1, summary: err.message });
        throw err;
      }

      if (dryRun) {
        return spec.onDryRun({ db, runId: id, runDir, usable, skipped, prompt, attachment, session: preparedSession ?? null, stdout });
      }

      if (!spec.steer && spec.startedMessage !== undefined && spec.startedMessage !== null) {
        recordStarted(db, id, spec.startedMessage);
      }
      spec.beforeLaunch?.({ skipped, stderr });
      const firstCaps = usable[0] ? runners.runnerCapabilities(usable[0].tool) : null;
      const agentSession = preparedSession !== undefined
        ? preparedSession
        : (firstCaps?.resume
          ? { id: firstCaps.clientSessionId ? randomUUID() : null, resume: false, startedAt: new Date(nowMs()).toISOString(), tool: usable[0].tool }
          : null);
      const preRow = db.getRun(id);
      if (terminatedSignal || preRow?.summary === 'stopped by user' || (preRow?.status === 'running' && preRow.pid !== db.pid)) {
        if (preRow?.status === 'running' && preRow.pid !== db.pid) return 0;
        const stopSummary = preRow?.summary === 'stopped by user' ? 'stopped by user' : `terminated by ${terminatedSignal}`;
        finishRound(db, id, { status: 'error', exitCode: 1, summary: stopSummary }, { event: true });
        return 1;
      }
      let result;
      try {
        result = await launchWithSession({
          db, runId: id,
          usable, prompt, runDir, workDir: spec.workDir, mode: spec.mode, attachment,
          allowedTools: spec.allowedTools ?? [], disallowedTools: spec.disallowedTools ?? [], approval: spec.approval ?? [], notify: spec.notify ?? null,
          config, env: spec.env(id), timeoutSeconds: spec.timeoutSeconds,
          checkStartup: spec.checkStartup ?? true, session: agentSession, setSession: null,
          launch, stdout, stderr, runnerClock, nowMs, ownerLabel: spec.ownerLabel,
        });
      } catch (err) {
        finishRound(db, id, { status: 'error', exitCode: 1, summary: err.message }, { event: true });
        throw err;
      }
      // If a steer preempted this process while it was running, exit quietly without finalizing the run.
      const latestRun = db.getRun(id);
      if (latestRun?.status === 'running' && latestRun.pid !== db.pid) {
        return 0;
      }
      return spec.afterAgentRun({ db, runId: id, runDir, result, metrics: extractRunMetrics(result, config), skipped, stdout, stderr });
    }

    // 2. Structured round path (recurring task, member shift, team round).
    const startedDate = new Date(nowMs());
    const round = dryRun ? null : beginRound(db, {
      kind: spec.kind,
      name: spec.name,
      taskId: spec.ownerIds?.taskId ?? null,
      teamId: spec.ownerIds?.teamId ?? null,
      memberId: spec.ownerIds?.memberId ?? null,
      pid: db.pid,
      base: spec.logBase,
      when: startedDate,
      startedAt: startedDate.toISOString(),
    });
    const runDir = round?.runDir ?? null;
    const runId = round?.id ?? null;
    if (runDir) {
      fs.writeFileSync(path.join(runDir, 'prompt.txt'), '');
      fs.writeFileSync(path.join(runDir, 'agent.log'), '');
      fs.writeFileSync(path.join(runDir, 'answer.md'), '');
    }

    let status = 'error';
    let summary = '';
    let actions = [];
    let nextCheckAt = spec.defaultErrorNextCheckAt ? spec.defaultErrorNextCheckAt(nowMs()) : null;
    let chosen = null;
    let agentExit = null;
    let runMetrics = {};
    let report = { findings: [], memory: [], messages: [] };
    let body = '';
    let warning = null;
    let unreadIds = [];
    let readUpdateIds = [];
    let readLeadMessageIds = [];
    let collected = '';
    let collectPath = null;
    let publishedReference = null;
    let promptResult = null;

    try {
      let { usable, skipped } = await selectRoundCandidates(config, {
        tier: spec.selection.fixed ? null : spec.selection.tier,
        fixed: spec.selection.fixed ?? null,
        allowPaid: spec.selection.allowPaid ?? false,
        quota: check,
        which,
      });

      let deepCandidates = [];
      let deepNote = null;
      let allSkipped = [...skipped];
      if (spec.selection.deep) {
        const plan = spec.selection.deep.plan({ db, runId, now: new Date(nowMs()) });
        if (plan.deep) {
          const deepSel = await selectRoundCandidates(config, {
            tier: spec.selection.deep.size,
            allowPaid: spec.selection.deep.allowPaid === true,
            quota: check,
            which,
          });
          allSkipped = [...deepSel.skipped, ...allSkipped];
          if (deepSel.usable.length) {
            deepCandidates = deepSel.usable;
            usable = [...deepSel.usable, ...usable];
          } else {
            deepNote = `Deep round wanted (${spec.selection.deep.size}) but no usable candidate (${skippedReasons(deepSel.skipped)}); running as ${spec.selection.tier}`;
          }
        } else if (plan.capped) {
          deepNote = `Deep round skipped: ${spec.selection.deep.maxPerHour} deep rounds already in the last hour; running as ${spec.selection.tier}`;
        }
      }

      recordSkippedCandidates(runDir, allSkipped);
      promptResult = await spec.prepare({
        db, runId, runDir, usable, skipped, deepCandidates, deepNote,
        now: new Date(nowMs()), collect,
      });
      const { attachment = null, session = null, extraDryRun = {} } = promptResult;
      const prompt = appendInstructionApprovalPrompt(promptResult.prompt, usable, spec.approval ?? [], config.preamble);
      unreadIds = promptResult.unreadIds ?? [];
      readUpdateIds = promptResult.readUpdateIds ?? [];
      readLeadMessageIds = promptResult.readLeadMessageIds ?? [];
      collected = promptResult.collected ?? '';
      collectPath = promptResult.collectPath ?? null;

      if (dryRun) {
        const dryOut = {
          candidate: usable[0] ?? null,
          ...(spec.selection.deep ? { deep: deepCandidates.length > 0, deep_note: deepNote } : {}),
          skipped,
          ...(session !== undefined && spec.session ? { session: session && { id: session.id, resume: session.resume } } : {}),
          ...extraDryRun,
          prompt,
        };
        stdout.write(`${JSON.stringify(dryOut, null, 2)}\n`);
        return 0;
      }

      writeRoundPrompt(runDir, prompt);
      if (deepNote) fs.appendFileSync(path.join(runDir, 'agent.log'), `${deepNote}\n`);

      const recordPlan = (candidate) => {
        const deepChosen = candidate ? deepCandidates.includes(candidate) : deepCandidates.length > 0;
        const planTier = spec.selection.fixed
          ? null
          : deepChosen ? spec.selection.deep.size : spec.selection.tier;
        db.setRunPlan(runId, {
          deep: deepChosen,
          tier: planTier,
          model: candidate ? formatCandidateLabel(candidate) : null,
        });
      };
      recordPlan(usable[0] ?? null);

      if (!usable.length) {
        status = 'skipped';
        summary = `No usable candidate: ${skippedReasons(skipped)}`;
      } else {
        if (!isDir(spec.workDir)) throw new Error(`working directory not found: ${spec.workDir}`);
        if ((spec.disallowedTools?.length ?? 0) > 0) {
          assertRoundCommunication(usable, spec.disallowedTools, spec.toolsWhere ?? '');
        }
        if (spec.startedMessage !== undefined && spec.startedMessage !== null) {
          recordStarted(db, runId, spec.startedMessage);
        }
        const preRound = db.getRun(runId);
        if (terminatedSignal || preRound?.summary === 'stopped by user' || (preRound?.status === 'running' && preRound.pid !== db.pid)) {
          if (preRound?.status === 'running' && preRound.pid !== db.pid) return 0;
          throw new Error(preRound?.summary === 'stopped by user' ? 'stopped by user' : `terminated by ${terminatedSignal}`);
        }
        const result = await launchWithSession({
          db,
          runId,
          usable,
          prompt,
          runDir,
          workDir: spec.workDir,
          mode: spec.mode,
          attachment,
          allowedTools: spec.allowedTools ?? [],
          disallowedTools: spec.disallowedTools ?? [],
          approval: spec.approval ?? [],
          notify: spec.notify ?? null,
          config,
          env: spec.env(runId),
          timeoutSeconds: spec.timeoutSeconds,
          checkStartup: true,
          session,
          setSession: spec.session?.set ?? null,
          launch,
          stdout,
          stderr,
          runnerClock,
          nowMs,
          ownerLabel: spec.ownerLabel,
        });
        chosen = result.chosen;
        agentExit = result.proc?.returncode ?? null;
        runMetrics = extractRunMetrics(result, config);
        // If a steer took over this run while we were running, exit quietly without finalizing it.
        const currentRoundRow = db.getRun(runId);
        if (currentRoundRow?.status === 'running' && currentRoundRow.pid !== db.pid) {
          return 0;
        }
        if (result.chosen) recordPlan(result.chosen);
        if (!result.chosen) throw new Error(`all candidates failed at startup${result.skipped.length ? `: ${skippedReasons(result.skipped)}` : ''}`);
        if (result.error) throw result.error;
        if (result.proc.returncode) throw new Error(`agent exited ${result.proc.returncode}`);
        const parsed = parseReport(result.answer, { ...spec.parse, now: new Date(nowMs()) });
        if (parsed.status === 'done') status = 'done';
        else if (parsed.status === 'ok' || parsed.status === 'issues') status = parsed.status;
        else status = parsed.findings.length ? 'issues' : 'ok';
        summary = parsed.summary;
        actions = parsed.actions;
        if (parsed.nextCheckAt !== null) nextCheckAt = parsed.nextCheckAt;
        warning = parsed.warning;
        report = parsed;
        body = agentMarkdown(result.answer);
      }
    } catch (err) {
      if (dryRun) throw err;
      summary = err.message;
    }

    if (warning) fs.appendFileSync(path.join(runDir, 'agent.log'), `\nWarning: ${warning}\n`);
    if (status === 'error') fs.appendFileSync(path.join(runDir, 'agent.log'), `\nError: ${summary}\n`);

    const endedDate = new Date(nowMs());
    const endedIso = endedDate.toISOString();
    const runStatus = status === 'done' ? 'ok' : status;

    // 3. Findings -> store tasks + report + best-effort sync outbox flush when a project is configured.
    if (spec.project) {
      let finalBody;
      if (status === 'error' || status === 'skipped') {
        let tails = '';
        for (const file of [path.join(runDir, 'agent.log'), path.join(runDir, 'answer.md'), collectPath].filter(Boolean)) {
          if (fs.existsSync(file)) tails += `\n\n--- ${path.basename(file)} tail ---\n${tail(file, ERROR_TAIL_CHARS)}`;
        }
        finalBody = `${status[0].toUpperCase()}${status.slice(1)}: ${summary}${tails}`;
      } else {
        finalBody = reportBody(body || summary, collected, report.notify ?? null);
      }
      const reportTitle = spec.project.title(endedDate);
      const extNames = syncExtensions ? (syncExtensions instanceof Map ? [...syncExtensions.keys()] : Object.keys(syncExtensions)) : syncExtensionNames(config);
      publishTaskReport(
        db,
        { name: spec.project.source, project: spec.project.project, assignee: spec.project.assignee, memberId: spec.project.memberId },
        { findings: report.findings ?? [], summary },
        { title: reportTitle, body: finalBody || summary, status: runStatus, runId, syncExtensions: extNames, now: endedIso },
      );
      const flushed = await flushOutbox(config, db, {
        now: () => endedDate, stderr, extensions: syncExtensions ?? null, spawn: syncSpawn, kill: syncKill,
      });
      publishedReference = flushed.reportRef ?? null;
    }

    // 4. Memory notes.
    if (spec.memory) {
      for (const note of report.memory ?? []) {
        const entry = typeof note === 'string' ? { scope: spec.memory.defaultScope, text: note } : note;
        await db.addMemory({ scope: entry.scope, text: entry.text, author: spec.memory.author });
      }
    }

    // 4b. A role improvement proposal: stored pending, never applied automatically.
    if (report.role_proposal && spec.ownerIds?.memberId) {
      db.createRoleProposal({ member_id: spec.ownerIds.memberId, text: report.role_proposal.text }, endedIso);
    }

    // 5. Post-step nextCheckAt override (e.g. schedule / every_minutes recurring tasks).
    const finalNextCheckAt = spec.computeNextCheckAt
      ? spec.computeNextCheckAt({ status, parsed: report, currentNextCheckAt: nextCheckAt, endedDate })
      : nextCheckAt;

    const previousRun = spec.previousRun?.(db, runId) ?? null;

    // 6. Finish run (atomically updates owner last_run_at, digest, next_check_at, read messages).
    const answerPath = path.join(runDir, 'answer.md');
    finishRound(db, runId, {
      status: runStatus,
      summary,
      actions,
      digest: report.digest,
      nextCheckAt: finalNextCheckAt,
      tool: chosen?.tool ?? null,
      model: chosen ? formatCandidateLabel(chosen) : undefined,
      exitCode: agentExit,
      ...runMetrics,
      readMessageIds: unreadIds,
      readUpdateIds,
      readLeadMessageIds,
      endedAt: endedIso,
    }, { event: Boolean(spec.recordEvents), answerPath: fs.existsSync(answerPath) ? answerPath : null });

    // 7. Store outgoing messages, alerts, and error streak notices for serve.
    const outgoingTexts = [...(report.messages ?? [])];
    if (spec.kind === 'task' && !outgoingTexts.length && status !== 'error' && status !== 'skipped') {
      const alert = taskAlert(report, publishedReference);
      if (alert !== null) outgoingTexts.push(alert);
    }
    let outgoing = [];
    if (spec.messageTarget) {
      outgoing = routeOutgoingMessages(db, spec.messageTarget, {
        messages: outgoingTexts,
        question: report.question ?? null,
        status,
        previousStatus: previousRun?.status ?? null,
        endedIso,
        runDir,
        messageMaxChars: config.policy?.messageMaxChars ?? 200,
        policy: config.policy,
        isBrief: Boolean(promptResult?.isBrief),
      });
    }

    // 8. Kind-specific post-step (awaiting_reply, done status, last_brief_on, status.json).
    await spec.afterRun?.({
      db, runId, runDir, status, runStatus, summary, actions, report, warning,
      endedDate, endedIso, publishedReference, promptResult,
      outgoing,
    });

    return status === 'error' ? 1 : 0;
  } finally {
    if (!dryRun) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    release?.();
    if (!store) db.close();
  }
}

// ---- Recurring task, member shift, and team round runners -------------------------------

/** Execute one recurring task round via the shared pipeline. */
export async function runRecurringTask(config, task, options = {}) {
  const db = options.store ?? openStore(config.root);
  const ownedStore = !options.store;
  try {
    const current = db.getTask(task.id ?? task) ?? task;
    if (!current) throw new Error(`task not found: ${task.id ?? task}`);
    if (!isRecurringTask(current)) throw new Error(`task ${current.id} is not a recurring task`);
    const member = current.member_id ? db.getMember(current.member_id) : null;
    if (!member) throw new Error(`recurring task ${current.id} has no member`);
    const team = member.team_id ? db.getTeam(member.team_id) : null;
    if (!options.dryRun && (member.paused_at || team?.paused_at)) return 0;
    const lead = team ? db.getTeamLead(team.id) : null;

    const effectivePersonaName = current.persona ?? member.role ?? null;
    const persona = effectivePersonaName ? loadConfiguredPersona(config, effectivePersonaName, { runMode: current.mode }) : null;
    const mode = options.dryRun ? 'read' : current.mode;
    const fixed = current.tool && current.model
      ? { tool: current.tool, model: current.model, ...(current.effort ? { effort: current.effort } : {}) }
      : null;
    const size = fixed ? null : (current.size ?? member.size ?? persona?.size ?? 'medium');
    const adaptive = !current.schedule && !current.every_minutes;
    const allowedTools = [...new Set([...(persona?.allowedTools ?? []), ...(current.allowed_tools ?? [])])];
    const disallowedTools = [...new Set([...(persona?.disallowedTools ?? []), ...(current.disallowed_tools ?? [])])];
    const approval = mergeApprovalPatterns(config.policy?.approval, persona?.approval, member?.approval, current.approval);
    const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
    const allUnread = db.unreadMessages('task', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    const planWakes = [...wakeReasons, ...unread.map((m) => m.text.trim()).filter(Boolean)];
    const reportScopes = taskReportScopes(current);

    return await executeRound(config, {
      kind: 'task',
      name: current.name ?? current.title,
      ownerLabel: `task ${current.id}`,
      lockPath: path.join(config.logsDir, 'tasks', `${current.id}.lock`),
      logBase: path.join(config.logsDir, 'tasks', current.id),
      ownerIds: { taskId: current.id, memberId: member.id },
      workDir,
      mode,
      selection: {
        tier: size,
        fixed,
        allowPaid: false,
        deep: current.deep_size ? {
          size: current.deep_size,
          allowPaid: current.deep_allow_paid === true,
          maxPerHour: current.deep_max_per_hour ?? 4,
          plan: ({ db: storeRef, runId, now }) => planRound(storeRef, current, { wakeReasons: planWakes, runId, now }),
        } : null,
      },
      allowedTools,
      disallowedTools,
      approval,
      toolsWhere: persona ? `persona '${persona.name}' disallowed_tools` : `task '${current.name ?? current.id}' disallowed_tools`,
      notify: `task:${current.id}`,
      startedMessage: `${mode} mode${current.project ? `, project ${current.project}` : ''}`,
      recordEvents: true,
      env: (runId) => ({ CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: `task:${current.id}`,
        ...(config.tasks?.find((task) => task.name === current.name)?.temporary_codex_home === true
          ? { CREWBOSS_TEMPORARY_CODEX_HOME: '1' } : {}) }),
      timeoutSeconds: (current.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES) * 60,
      parse: { kind: 'task', adaptive, memoryScopes: reportScopes, defaultNextCheckMinutes: config.policy?.defaultNextCheckMinutes },
      memory: { defaultScope: `task:${current.id}`, author: `task:${current.id}` },
      project: current.project ? {
        source: current.name ?? `task:${current.id}`,
        project: current.project,
        assignee: member.name,
        memberId: member.id,
        title: (date) => `${current.title} ${humanStamp(date)}`,
      } : null,
      session: {
        set: (sid, startedAt) => db.setTaskSession(current.id, sid, startedAt),
      },
      messageTarget: {
        kind: 'task',
        ownerId: current.id,
        title: current.title,
        member,
        team,
        lead,
        languageHint: current.goal || current.title,
        userReply: hasDirectUserMessage(db, unread),
      },
      defaultErrorNextCheckAt: (nowTimestamp) => new Date(nowTimestamp + 60 * MINUTES).toISOString(),
      computeNextCheckAt: ({ status, currentNextCheckAt, endedDate }) => {
        if (!adaptive) return computeNextCheckAt(current, endedDate);
        if (status === 'error') return new Date(endedDate.getTime() + 60 * MINUTES).toISOString();
        return currentNextCheckAt;
      },
      previousRun: (storeRef, runId) => storeRef.listRuns({ kind: 'task', taskId: current.id, limit: 2 }).find((r) => r.id !== runId),
      prepare: async ({ db: storeRef, runId, runDir, usable, deepCandidates, now, collect }) => {
        let collected = '';
        let collectPath = null;
        if (current.collect) {
          const modDir = current.source?.startsWith('mod:') ? config.mods?.[current.source.slice(4)]?.dir : null;
          const collectTimeout = (current.collect_timeout_minutes ?? 10) * 60;
          collected = await collect(current.collect, collectTimeout, {
            cwd: config.root,
            env: modDir ? { ...process.env, CREWBOSS_MOD_DIR: modDir } : process.env,
          });
          if (runDir) {
            collectPath = path.join(runDir, 'collect.txt');
            fs.writeFileSync(collectPath, collected, 'utf8');
          }
        }
        const openTasks = current.project ? storeRef.openTasks(current.project) : [];
        const scopes = taskMemoryScopes(current, { member, team, personaName: effectivePersonaName });
        const memory = await memorySection(storeRef, scopes, config.memoryMaxBytes);
        const communication = current.prompt_file
          ? communicationSection(config.preamble, { claude: usable[0]?.tool === 'claude' })
          : '';
        const roundKind = !current.deep_size ? null : deepCandidates.length ? 'deep' : 'sweep';
        const { prompt, attachment } = buildTaskPrompt(config, current, {
          persona, member, team, lead, mode, memory, communication,
          runs: storeRef.listRuns({ kind: 'task', taskId: current.id, limit: 6 }).filter((r) => r.id !== runId && r.ended_at).slice(0, 5),
          openTasks,
          messages: storeRef.listMessages('task', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
          unread, wakeReasons, roundKind, collected, collectPath, now,
        });
        const lastRun = storeRef.listRuns({ kind: 'task', taskId: current.id, limit: 3 }).find((r) => r.id !== runId && r.ended_at);
        const firstTaskCaps = usable[0] ? runners.runnerCapabilities(usable[0].tool) : null;
        const session = firstTaskCaps?.resume
          ? planSession(current, lastRun, now, randomUUID, {
            ...sessionWindows(config),
            tool: usable[0].tool,
            clientSessionId: firstTaskCaps.clientSessionId,
          })
          : null;
        return { prompt, attachment, session, unreadIds: allUnread.map((m) => m.id), collected, collectPath };
      },
      afterRun: ({ db: storeRef, runDir, status, runStatus, summary, actions, report, warning, endedIso }) => {
        const pendingReply = storeRef.unreadMessages('task', current.id).length > 0;
        if (report.question && !pendingReply) storeRef.setTaskAwaitingReply(current.id, true, endedIso);
        if (status === 'done' && current.source === 'store' && !pendingReply) {
          storeRef.setTaskStatus(current.id, 'done', { now: endedIso });
        }
        writeJson(path.join(runDir, 'status.json'), {
          status: runStatus,
          summary,
          actions,
          next_check_at: storeRef.getTask(current.id).next_check_at,
          warning,
        });
      },
    }, { ...options, store: db });
  } finally {
    if (ownedStore) db.close();
  }
}

/** Execute one member shift via the shared pipeline. */
export async function runMember(config, member, options = {}) {
  const db = options.store ?? openStore(config.root);
  const ownedStore = !options.store;
  try {
    const current = db.getMember(member.id ?? member) ?? member;
    if (!current) throw new Error(`member not found: ${member.id ?? member}`);
    const team = current.team_id ? db.getTeam(current.team_id) : null;
    if (!options.dryRun && (current.paused_at || team?.paused_at)) return 0;
    const lead = team ? db.getTeamLead(team.id) : null;
    const persona = current.role ? loadConfiguredPersona(config, current.role, { runMode: current.mode ?? null }) : null;
    const mode = current.mode ?? persona?.mode ?? 'write';
    const size = current.size ?? persona?.size ?? 'medium';
    const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
    const allUnread = db.unreadMessages('member', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    const syncExts = options.syncExtensions
      ? (options.syncExtensions instanceof Map ? [...options.syncExtensions.keys()] : Object.keys(options.syncExtensions))
      : syncExtensionNames(config);
    let focusTask = null;
    let initialCommentCount = 0;

    return await executeRound(config, {
      kind: 'member',
      name: current.name,
      ownerLabel: `member ${current.name}`,
      lockPath: path.join(config.logsDir, 'members', `${current.id}.lock`),
      logBase: path.join(config.logsDir, 'members', current.id),
      ownerIds: { memberId: current.id },
      workDir,
      mode,
      selection: { tier: size, allowPaid: false },
      allowedTools: persona?.allowedTools ?? [],
      disallowedTools: persona?.disallowedTools ?? [],
      approval: mergeApprovalPatterns(config.policy?.approval, persona?.approval, current.approval),
      toolsWhere: persona ? `persona '${persona.name}' disallowed_tools` : '',
      notify: `member:${current.id}`,
      env: (runId) => ({ CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: `member:${current.id}` }),
      timeoutSeconds: DEFAULT_ROUND_TIMEOUT_MINUTES * 60,
      parse: { kind: 'member', memoryScopes: [`member:${current.id}`] },
      memory: { defaultScope: `member:${current.id}`, author: `member:${current.id}` },
      messageTarget: {
        kind: 'member',
        ownerId: current.id,
        title: current.name,
        member: current,
        team,
        lead,
        languageHint: current.name,
        userReply: hasDirectUserMessage(db, unread),
      },
      prepare: async ({ db: storeRef, runId, usable, now }) => {
        const scopes = [
          'global', `member:${current.id}`,
          ...(team ? [`team:${team.id}`] : []),
          ...(current.role ? [`persona:${current.role}`] : []),
        ];
        const openTasks = storeRef.listTasks({ recurring: false, memberId: current.id })
          .filter((t) => t.status === 'open' || t.status === 'in_progress')
          .sort(compareMemberTasks);
        focusTask = selectMemberTask(openTasks, allUnread);
        let focusComments = [];
        if (focusTask) {
          focusComments = storeRef.comments(focusTask.id);
          initialCommentCount = focusComments.length;
          if (!options.dryRun && usable.length > 0 && focusTask.status === 'open') {
            const updated = storeRef.setTaskStatus(focusTask.id, 'in_progress', {
              now: now.toISOString(),
              syncExtensions: syncExts,
            });
            if (updated) {
              focusTask = updated;
              const idx = openTasks.findIndex((t) => t.id === updated.id);
              if (idx >= 0) openTasks[idx] = updated;
            }
          }
        }
        const prompt = buildMemberPrompt(config, current, {
          persona, team, lead, mode,
          memory: await memorySection(storeRef, scopes, config.memoryMaxBytes),
          runs: storeRef.listRuns({ memberId: current.id, limit: 6 }).filter((r) => r.id !== runId && r.ended_at).slice(0, 5),
          openTasks,
          currentTask: focusTask,
          currentTaskComments: focusComments.slice(-5),
          messages: storeRef.listMessages('member', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
          pendingQuestions: storeRef.listPendingUserQuestions('member', current.id),
          unread, wakeReasons, teammates: team ? storeRef.listMembers({ teamId: team.id }) : [], now,
        });
        return { prompt, unreadIds: allUnread.map((m) => m.id) };
      },
      afterRun: async ({ db: storeRef, runDir, status, summary, actions, report, warning, endedDate, endedIso }) => {
        if (focusTask && status !== 'error' && status !== 'skipped') {
          const latest = storeRef.getTask(focusTask.id);
          if (latest && latest.status !== 'done') {
            if (status === 'done') {
              storeRef.setTaskStatus(latest.id, 'done', { now: endedIso, syncExtensions: syncExts });
            } else if (storeRef.comments(latest.id).length === initialCommentCount) {
              const note = report?.question ? `${summary}\n\nQuestion: ${report.question}` : summary;
              if (note.trim()) {
                storeRef.addComment(latest.id, { author: current.name, body: note }, { now: endedIso, syncExtensions: syncExts });
              }
            }
          }
        }
        if (focusTask && syncExts.length) {
          await flushOutbox(config, storeRef, {
            now: () => endedDate,
            stderr: options.stderr ?? process.stderr,
            extensions: options.syncExtensions ?? null,
            spawn: options.syncSpawn,
            kill: options.syncKill,
          });
        }
        writeJson(path.join(runDir, 'status.json'), { status, summary, actions, warning });
      },
    }, { ...options, store: db });
  } finally {
    if (ownedStore) db.close();
  }
}

/** Execute one team round (the team lead's work) via the shared pipeline. */
export async function runTeam(config, team, options = {}) {
  const db = options.store ?? openStore(config.root);
  const ownedStore = !options.store;
  try {
    const current = db.getTeam(team.id ?? team) ?? team;
    if (!current) throw new Error(`team not found: ${team.id ?? team}`);
    if (!options.dryRun && current.paused_at) return 0;
    const lead = db.getTeamLead(current.id);
    const persona = lead?.role ? loadConfiguredPersona(config, lead.role, { runMode: lead.mode ?? null }) : null;
    const mode = lead?.mode ?? persona?.mode ?? 'write';
    const size = lead?.size ?? persona?.size ?? 'medium';
    const workDir = persona ? path.resolve(config.root, persona.dir) : config.root;
    const allUnread = db.unreadMessages('team', current.id);
    const unread = allUnread.filter((m) => m.kind !== 'wake');
    const wakeReasons = allUnread.filter((m) => m.kind === 'wake' && m.text.trim() !== '').map((m) => m.text.trim());
    let isBrief = false;
    let briefHeldIds = [];

    return await executeRound(config, {
      kind: 'team',
      name: current.name,
      ownerLabel: `team ${current.id}`,
      lockPath: path.join(config.logsDir, 'teams', `${current.id}.lock`),
      logBase: path.join(config.logsDir, 'teams', current.id),
      ownerIds: { teamId: current.id, memberId: lead?.id ?? null },
      workDir,
      mode,
      selection: { tier: size, allowPaid: false },
      allowedTools: persona?.allowedTools ?? [],
      disallowedTools: persona?.disallowedTools ?? [],
      approval: mergeApprovalPatterns(config.policy?.approval, persona?.approval, lead?.approval),
      toolsWhere: persona ? `persona '${persona.name}' disallowed_tools` : '',
      notify: `team:${current.id}`,
      env: (runId) => ({ CREWBOSS_RUN_ID: String(runId), CREWBOSS_CONFIG: config.path, CREWBOSS_NOTIFY: `team:${current.id}` }),
      timeoutSeconds: (current.timeout_minutes ?? DEFAULT_ROUND_TIMEOUT_MINUTES) * 60,
      parse: { kind: 'team', memoryScopes: [...(lead ? [`member:${lead.id}`] : []), `team:${current.id}`],
        heartbeatMinutes: config.policy?.heartbeatMinutes },
      memory: { defaultScope: lead ? `member:${lead.id}` : `team:${current.id}`,
        author: lead ? `member:${lead.id}` : `team:${current.id}` },
      session: {
        set: (sid, startedAt) => db.setTeamSession(current.id, sid, startedAt),
      },
      messageTarget: {
        kind: 'team',
        ownerId: current.id,
        title: current.name,
        member: lead,
        team: current,
        lead,
        languageHint: current.goal || current.name,
        userReply: hasDirectUserMessage(db, unread),
      },
      defaultErrorNextCheckAt: (nowTimestamp) => new Date(nowTimestamp + 60 * MINUTES).toISOString(),
      previousRun: (storeRef, runId) => storeRef.listRuns({ kind: 'team', teamId: current.id, limit: 2 }).find((r) => r.id !== runId),
      prepare: async ({ db: storeRef, runId, usable, now }) => {
        const fullTeam = { ...current, watches: storeRef.listWatches({ teamId: current.id }) };
        const scopes = [
          'global', `team:${current.id}`,
          ...(lead ? [`member:${lead.id}`] : []),
          ...(lead?.role ? [`persona:${lead.role}`] : []),
        ];
        const updates = storeRef.unreadTeamUpdates(current.id);
        const leadInbox = lead ? storeRef.unreadMessages('member', lead.id) : [];
        const memberUpdates = leadInbox.filter((m) => m.kind !== 'wake');
        const memberWakeReasons = leadInbox.filter((m) => m.kind === 'wake' && m.text.trim() !== '')
          .map((m) => `lead inbox: ${m.text.trim()}`);
        isBrief = Boolean(options.brief || (unread.length === 0 && isBriefDue(current, now)));
        const teamMembers = storeRef.listMembers({ teamId: current.id });
        const memberLatestRuns = storeRef.listLatestRunsByMember(teamMembers.map((m) => m.id));
        const memberReviewRuns = isBrief
          ? storeRef.listRunsByMemberBatch(teamMembers.map((m) => m.id), {
            since: current.last_brief_at ?? (current.last_brief_on ? `${current.last_brief_on}T00:00:00` : null),
          }) : new Map();
        const allOpenTasks = teamMembers.length ? storeRef.listTasks({ recurring: false }) : [];
        const tasksByMember = new Map();
        for (const t of allOpenTasks) {
          if (!t.member_id) continue;
          const list = tasksByMember.get(t.member_id) ?? [];
          list.push(t);
          tasksByMember.set(t.member_id, list);
        }
        const members = teamMembers.map((m) => ({
          ...m,
          open_tasks: tasksByMember.get(m.id) ?? [],
          last_run: memberLatestRuns.get(m.id) ?? null,
          review_runs: memberReviewRuns.get(m.id) ?? [],
        }));
        const proposals = storeRef.listRoleProposals({ teamId: current.id, status: 'pending' });
        const owned = storeRef.listTasks({ recurring: true, status: 'all', teamId: current.id, includeRetired: false });
        const ownedIds = owned.map((t) => t.id);
        const latestRuns = storeRef.listLatestRunsByTask(ownedIds);
        const briefRuns = isBrief
          ? storeRef.listRunsByTaskBatch(ownedIds, { since: current.last_brief_on ? `${current.last_brief_on}T00:00:00` : null, limitPerTask: 5 })
          : new Map();
        const waitingQuestions = storeRef.listWaitingTaskQuestions(ownedIds);
        const tasks = owned.map((t) => ({
          ...t,
          last_run: latestRuns.get(t.id) ?? null,
          recent_runs: isBrief ? (briefRuns.get(t.id) ?? []) : [],
          waiting_question: t.awaiting_reply ? (waitingQuestions.get(t.id) ?? null) : null,
        }));
        const heldMessages = isBrief ? storeRef.heldTeamMessages(current.id) : [];
        briefHeldIds = heldMessages.map((m) => m.id);
        const prompt = buildTeamPrompt(config, fullTeam, {
          lead, persona, mode, members, otherTeams: storeRef.listTeams(), tasks, brief: isBrief, proposals,
          heldMessages,
          pendingQuestions: storeRef.listPendingUserQuestions('team', current.id),
          memory: await memorySection(storeRef, scopes, config.memoryMaxBytes),
          messages: storeRef.listMessages('team', current.id, { limit: RECENT_MESSAGE_LIMIT, conversationOnly: true }),
          unread, updates, memberUpdates, wakeReasons: [...wakeReasons, ...memberWakeReasons], now,
        });
        const lastRun = storeRef.listRuns({ kind: 'team', teamId: current.id, limit: 3 }).find((r) => r.id !== runId && r.ended_at);
        const firstTeamCaps = usable[0] ? runners.runnerCapabilities(usable[0].tool) : null;
        const session = firstTeamCaps?.resume
          ? planSession(current, lastRun, now, randomUUID, {
            ...sessionWindows(config),
            tool: usable[0].tool,
            clientSessionId: firstTeamCaps.clientSessionId,
          })
          : null;
        return {
          prompt,
          session,
          isBrief,
          unreadIds: allUnread.map((m) => m.id),
          readUpdateIds: updates.map((m) => m.id),
          readLeadMessageIds: leadInbox.map((m) => m.id),
        };
      },
      afterRun: ({ db: storeRef, runDir, status, summary, actions, report, warning, endedDate, endedIso, outgoing }) => {
        const briefSent = outgoing.some((m) => m.owner_kind === 'team' && m.owner_id === current.id && m.kind === 'message');
        if (isBrief && (status === 'ok' || status === 'issues') && (!briefHeldIds.length || briefSent)) {
          storeRef.setTeamLastBrief(current.id, localDateString(endedDate), endedIso);
          if (briefSent && briefHeldIds.length) storeRef.markHeldTeamMessagesRead(current.id, briefHeldIds, endedIso);
        }
        const pendingReply = storeRef.unreadMessages('team', current.id).length > 0;
        if (report.question && !pendingReply) storeRef.clearTeamNextCheck(current.id, endedIso);
        writeJson(path.join(runDir, 'status.json'), {
          status,
          summary,
          actions,
          next_check_at: storeRef.getTeam(current.id).next_check_at,
          warning,
        });
      },
    }, { ...options, store: db });
  } finally {
    if (ownedStore) db.close();
  }
}
