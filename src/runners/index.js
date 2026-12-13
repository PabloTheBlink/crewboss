/** CLI runners: build each tool's command, launch it with live log streaming, and fall back within a tier on startup failure. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { communicationNotes } from '../events.js';
import { findBinary } from '../fsutil.js';
import { formatCandidateLabel } from '../label.js';
import { DEFAULT_STOP_GRACE_MS, killGroup, signalGroup, waitForExit } from '../process.js';
import { isoNow } from '../rundir.js';
import { withoutSessionCredentials } from '../session.js';
import { storePath } from '../store.js';
import * as agy from './agy.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as opencode from './opencode.js';

export const RUNNERS = { claude, codex, agy, opencode };
export const TOOLS = new Set(Object.keys(RUNNERS));
export const MODES = new Set(['read', 'write']);
export const STARTUP_ERROR_STRINGS = ['429', 'model_not_found', 'Free usage limit', 'quota'];
const STARTUP_WINDOW_SECONDS = 60;

/**
 * Persistent Codex state linked from a per-run temporary `CODEX_HOME` back to the source home.
 * - `sessions` and `log` are ensured in `sourceHome` so `codex exec resume` and logs survive cleanup.
 * - Optional persistent dirs and files are linked when present in `sourceHome`.
 * - Excluded intentionally: `auth.json` (copied + atomic write-back), `config.toml` (isolated copy),
 *   `rules/` (per-run execpolicy), SQLite files (`*.sqlite*`, unsafe to symlink without WAL/SHM),
 *   and ephemeral lock/tmp/daemon entries.
 */
const CODEX_ENSURED_PERSISTENT_DIRS = ['sessions', 'log'];
const CODEX_OPTIONAL_PERSISTENT_DIRS = [
  'skills',
  'cache',
  'plugins',
  'packages',
  'shell_snapshots',
  'generated_images',
];
const CODEX_OPTIONAL_PERSISTENT_FILES = [
  'history.jsonl',
  'session_index.jsonl',
  'models_cache.json',
  'installation_id',
  'version.json',
];

function linkCodexPersistentState(sourceHome, temporaryHome, warn) {
  for (const name of CODEX_ENSURED_PERSISTENT_DIRS) {
    const source = path.join(sourceHome, name);
    try {
      let stat;
      try {
        stat = fs.statSync(source);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        fs.mkdirSync(source, { recursive: true, mode: 0o700 });
        stat = fs.statSync(source);
      }
      if (stat.isDirectory()) {
        fs.symlinkSync(source, path.join(temporaryHome, name), 'dir');
      }
    } catch (err) {
      warn(`could not link Codex ${name}: ${err.message}`);
    }
  }
  for (const name of CODEX_OPTIONAL_PERSISTENT_DIRS) {
    const source = path.join(sourceHome, name);
    try {
      if (fs.statSync(source).isDirectory()) {
        fs.symlinkSync(source, path.join(temporaryHome, name), 'dir');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`could not link Codex ${name}: ${err.message}`);
    }
  }
  for (const name of CODEX_OPTIONAL_PERSISTENT_FILES) {
    const source = path.join(sourceHome, name);
    try {
      if (fs.statSync(source).isFile()) {
        fs.symlinkSync(source, path.join(temporaryHome, name), 'file');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') warn(`could not link Codex ${name}: ${err.message}`);
    }
  }
}

export function getRunner(tool) {
  const runner = RUNNERS[tool];
  if (!runner) throw new Error(`unknown tool '${tool}', expected one of ${[...TOOLS].sort().join(', ')}`);
  return runner;
}

export function runnerCapabilities(tool) {
  return getRunner(tool).CAPABILITIES;
}

export function buildCommand(candidate, prompt, {
  runDir, workDir, storeDir = null, mode = 'write', attachment = null,
  allowedTools = [], disallowedTools = [], approval = [], notify = null,
  session = null, configPath = null,
} = {}) {
  if (!MODES.has(mode)) throw new Error(`invalid mode '${mode}'`);
  const resolvedStoreDir = storeDir ?? (
    candidate.tool === 'codex' && mode === 'write' && workDir ? path.dirname(storePath(workDir)) : null
  );
  return getRunner(candidate.tool).buildCommand(candidate, prompt, {
    runDir, workDir, storeDir: resolvedStoreDir, mode, attachment,
    allowedTools, disallowedTools, approval, notify, session, configPath,
  });
}

/** Extra environment variables produced by the runner (e.g. OPENCODE_CONFIG_CONTENT for opencode). */
export function buildEnv(candidate, {
  mode = 'write', allowedTools = [], disallowedTools = [], approval = [], notify = null, configPath = null,
} = {}) {
  const runner = getRunner(candidate.tool);
  return typeof runner.buildEnv === 'function'
    ? runner.buildEnv(candidate, { mode, allowedTools, disallowedTools, approval, notify, configPath })
    : {};
}

/** Notes for agent.log: the runner's own warnings, unmappable tool patterns, and approval mechanism notes. */
export function launchWarnings(candidate, { mode = 'write', allowedTools = [], disallowedTools = [], approval = [] } = {}) {
  const runner = getRunner(candidate.tool);
  const notes = [...runner.warnings(candidate)];
  const channel = runner.communicationNote(mode);
  if (channel) notes.push(channel);
  if (candidate.tool === 'claude') notes.push(...communicationNotes(disallowedTools));
  if (typeof runner.toolListWarnings === 'function') {
    notes.push(...runner.toolListWarnings({ mode, allowedTools, disallowedTools, approval }));
  } else if (!runner.SUPPORTS_TOOL_LISTS) {
    if (allowedTools.length) notes.push(`warning: allowed_tools is not supported by ${candidate.tool} and was ignored`);
    if (disallowedTools.length) notes.push(`warning: disallowed_tools is not supported by ${candidate.tool} and was ignored`);
  }
  const appNote = typeof runner.approvalNote === 'function' ? runner.approvalNote(approval) : null;
  if (appNote) notes.push(appNote);
  return notes;
}

/**
 * Run the candidate's CLI with stdin closed. Both stdout and stderr stream live to agent.log
 * as chunks arrive (no buffering until exit). `answer.md` gets the parsed answer (or codex's `-o`).
 * `env` is added to the child's environment (crewboss puts CREWBOSS_RUN_ID and CREWBOSS_CONFIG
 * there for every runner). Resolves with `{returncode, duration, sessionId, usage, costUsd, actualModel}`.
 */
export async function launch(candidate, prompt, runDir, workDir, {
  mode = 'write',
  attachment = null,
  allowedTools = [],
  disallowedTools = [],
  approval = [],
  notify = null,
  storeDir = null,
  configPath = null,
  env = {},
  timeoutSeconds = null,
  session = null,
  onSessionId = null,
  onSpawn = null,
  spawn = nodeSpawn,
  which = findBinary,
  kill = process.kill.bind(process),
} = {}) {
  const runner = getRunner(candidate.tool);
  const binary = which(candidate.tool);
  if (!binary) {
    throw new Error(`Required binary '${candidate.tool}' not found in PATH: ${process.env.PATH ?? ''}`);
  }
  const effectiveConfigPath = configPath ?? env.CREWBOSS_CONFIG ?? null;
  const cmd = buildCommand(candidate, prompt, {
    runDir, workDir, storeDir, mode, attachment,
    allowedTools, disallowedTools, approval, notify, session, configPath: effectiveConfigPath,
  });
  cmd[0] = binary;
  const runnerEnv = buildEnv(candidate, {
    mode, allowedTools, disallowedTools, approval, notify, configPath: effectiveConfigPath,
  });

  const answerPath = path.join(runDir, 'answer.md');
  const logPath = path.join(runDir, 'agent.log');
  const logFd = fs.openSync(logPath, 'a');
  const warn = (message) => {
    try {
      fs.writeSync(logFd, `warning: ${message}\n`);
    } catch {
      try { process.stderr.write(`warning: ${message}\n`); } catch { /* preserve the child's result */ }
    }
  };
  try {
    for (const note of launchWarnings(candidate, { mode, allowedTools, disallowedTools, approval })) fs.writeSync(logFd, `${note}\n`);
    const stdio = ['ignore', 'pipe', 'pipe'];
    const start = performance.now();
    const childEnv = withoutSessionCredentials({ ...process.env, ...env, ...runnerEnv });
    let temporaryHome = null;
    let sourceHome = null;
    let originalAuth = null;
    let returncode;
    let childSignal = null;
    let parentSignal = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let liveSessionId = null;
    let stdoutLineBuf = '';
    const inspectLine = (line) => {
      if (liveSessionId || typeof runner.extractSessionIdFromLine !== 'function') return;
      const found = runner.extractSessionIdFromLine(line);
      if (found) {
        liveSessionId = found;
        try { onSessionId?.(found); } catch { /* best-effort live callback */ }
      }
    };
    const appendLog = (chunk) => {
      try { fs.writeSync(logFd, chunk); } catch { /* ignore log write errors after close */ }
    };
    try {
      const codexRules = candidate.tool === 'codex'
        ? codex.buildCodexPolicy({ mode, allowedTools, disallowedTools, approval }).execpolicyRules
        : null;
      if (candidate.tool === 'codex' && (childEnv.CREWBOSS_TEMPORARY_CODEX_HOME === '1' || codexRules)) {
        delete childEnv.CREWBOSS_TEMPORARY_CODEX_HOME;
        temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-codex-'));
        fs.chmodSync(temporaryHome, 0o700);
        sourceHome = path.resolve(childEnv.CODEX_HOME || path.join(os.homedir(), '.codex'));
        for (const name of ['auth.json', 'config.toml']) {
          const source = path.join(sourceHome, name);
          try {
            const stat = fs.statSync(source, { bigint: true });
            if (stat.isFile()) {
              const target = path.join(temporaryHome, name);
              fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
              fs.chmodSync(target, 0o600);
              if (name === 'auth.json') originalAuth = { content: fs.readFileSync(target), mtimeNs: stat.mtimeNs };
            }
          } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
        }
        linkCodexPersistentState(sourceHome, temporaryHome, warn);
        if (codexRules) {
          const rulesDir = path.join(temporaryHome, 'rules');
          fs.mkdirSync(rulesDir, { mode: 0o700 });
          fs.writeFileSync(path.join(rulesDir, 'crewboss.rules'), codexRules, { encoding: 'utf8', mode: 0o600 });
        }
        childEnv.CODEX_HOME = temporaryHome;
      }
      // Always spawn the runner CLI in its own process group (`detached: true`) so
      // `run_stop`/`run_steer` and timeout cleanup can reliably signal `-child.pid`
      // without touching any enclosing shell's process group.
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: workDir, stdio, env: childEnv, detached: true,
      });
      if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
        try { onSpawn?.(child.pid); } catch { /* best-effort live callback */ }
      }
      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          stdoutChunks.push(buf);
          appendLog(buf);
          stdoutLineBuf += buf.toString('utf8');
          let nl;
          while ((nl = stdoutLineBuf.indexOf('\n')) >= 0) {
            inspectLine(stdoutLineBuf.slice(0, nl));
            stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
          }
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          stderrChunks.push(buf);
          appendLog(buf);
        });
      }
      // Forward parent termination signals to the detached runner process group,
      // and SIGKILL it on process exit so a dying parent never leaves an orphan group.
      let childClosed = false;
      let escalationTimer = null;
      child.once?.('close', (_code, sig) => {
        childClosed = true;
        childSignal = sig ?? null;
      });
      child.once?.('error', () => {
        childClosed = true;
      });
      const forwardSignal = (signal) => {
        parentSignal = parentSignal ?? signal;
        if (childClosed || !child?.pid) return;
        signalGroup(child.pid, signal, kill);
        if ((signal === 'SIGTERM' || signal === 'SIGHUP') && !escalationTimer) {
          escalationTimer = setTimeout(() => {
            if (!childClosed && child?.pid) killGroup(child.pid, kill);
          }, DEFAULT_STOP_GRACE_MS);
          escalationTimer.unref?.();
        }
      };
      const onSigInt = () => forwardSignal('SIGINT');
      const onSigTerm = () => forwardSignal('SIGTERM');
      const onSigHup = () => forwardSignal('SIGHUP');
      const onExit = () => {
        if (!childClosed && child?.pid) killGroup(child.pid, kill);
      };
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);
      process.on('SIGHUP', onSigHup);
      process.on('exit', onExit);
      try {
        returncode = await waitForExit(child, { timeoutSeconds, kill });
      } finally {
        childClosed = true;
        clearTimeout(escalationTimer);
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        process.off('SIGHUP', onSigHup);
        process.off('exit', onExit);
      }
    } finally {
      if (temporaryHome) {
        try {
          const temporaryAuth = path.join(temporaryHome, 'auth.json');
          if (fs.existsSync(temporaryAuth)) {
            const content = fs.readFileSync(temporaryAuth);
            if (!originalAuth || !content.equals(originalAuth.content)) {
              const sourceAuth = path.join(sourceHome, 'auth.json');
              let sourceChanged;
              try {
                const stat = fs.statSync(sourceAuth, { bigint: true });
                sourceChanged = !originalAuth || stat.mtimeNs !== originalAuth.mtimeNs
                  || !fs.readFileSync(sourceAuth).equals(originalAuth.content);
              } catch (err) {
                if (err.code !== 'ENOENT') throw err;
                sourceChanged = !!originalAuth;
              }
              if (sourceChanged) {
                warn('source Codex auth.json changed during run; refreshed credentials were not copied back');
              } else {
                const sibling = path.join(sourceHome, `.auth.json.crewboss-${process.pid}-${randomUUID()}.tmp`);
                try {
                  fs.writeFileSync(sibling, content, { flag: 'wx', mode: 0o600 });
                  fs.renameSync(sibling, sourceAuth);
                } finally {
                  fs.rmSync(sibling, { force: true });
                }
              }
            }
          }
        } catch (err) {
          warn(`could not copy Codex auth.json back: ${err.message}`);
        } finally {
          fs.rmSync(temporaryHome, { recursive: true, force: true });
        }
      }
    }
    if (stdoutLineBuf.trim()) inspectLine(stdoutLineBuf);
    const duration = (performance.now() - start) / 1000;
    const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
    const stderrText = Buffer.concat(stderrChunks).toString('utf8');
    const parsed = runner.parseOutput(stdoutText, { answerPath, logText: `${stdoutText}\n${stderrText}` });
    if (runner.ANSWER_ON_STDOUT) {
      fs.writeFileSync(answerPath, parsed.answer ?? stdoutText, 'utf8');
    }
    const resolvedSessionId = parsed.sessionId
      ?? liveSessionId
      ?? (session?.resume && session?.id ? session.id : null)
      ?? (runner.CAPABILITIES.clientSessionId && session?.id ? session.id : null);
    const effectiveReturncode = returncode === 0 && parsed.failed ? 1 : returncode;
    return {
      returncode: effectiveReturncode,
      duration,
      sessionId: resolvedSessionId,
      usage: parsed.usage ?? null,
      costUsd: parsed.costUsd ?? null,
      actualModel: parsed.actualModel ?? null,
      signal: childSignal ?? parentSignal,
    };
  } finally {
    fs.closeSync(logFd);
  }
}

/**
 * Empty answers and agy's own "no output produced" line are startup failures at any duration.
 * Other recognized errors and non-zero exits only count within 60 s. The optional
 * answer text is supplied by launchWithFallback, never searched for error strings.
 */
export function isStartupFailure(returncode, duration, logText, answerText = null) {
  const emptyAnswer = answerText !== null && !answerText.trim();
  if (returncode === 0 && answerText !== null && !emptyAnswer) return [false, ''];
  if (logText.split(/\r?\n/).some((line) => /^\s*(?:(?:jetski|error|output)\s*:\s*)?no output produced\s*$/i.test(line))) {
    return [true, "log contains 'no output produced'"];
  }
  const failedRun = returncode !== 0 || emptyAnswer;
  if (failedRun && duration <= STARTUP_WINDOW_SECONDS) {
    const errorOutput = logText.split(/\r?\n/).filter((line) =>
      /^\s*error\b/i.test(line)
      || /\b(?:HTTP 429|status 429|Too Many Requests|rate limit|usage limit)\b/i.test(line));
    for (const err of STARTUP_ERROR_STRINGS) {
      if (errorOutput.some((line) => line.includes(err) || (err === 'quota' && line.toLowerCase().includes('quota')))) {
        return [true, `log contains '${err}'`];
      }
    }
    if (returncode !== 0) return [true, `non-zero exit ${returncode} within 60 s (${duration.toFixed(1)}s)`];
  }
  if (emptyAnswer) return [true, 'empty answer'];
  return [false, ''];
}

function readLogFrom(logPath, offset) {
  if (!fs.existsSync(logPath)) return '';
  const text = fs.readFileSync(logPath, 'utf8');
  const bytes = Buffer.from(text, 'utf8');
  const start = bytes.length < offset ? 0 : offset;
  return bytes.subarray(start).toString('utf8');
}

/** Resolve the session argument to pass to a given candidate based on its declared capabilities. */
function sessionForCandidate(candidate, session) {
  if (!session) return null;
  const caps = getRunner(candidate.tool).CAPABILITIES;
  if (!caps.resume) return null;
  if (session.resume) {
    if (session.tool && session.tool !== candidate.tool) return null;
    return session;
  }
  if (caps.clientSessionId) return session;
  return { id: null, resume: false, startedAt: session.startedAt ?? null, tool: candidate.tool };
}

/**
 * Try candidates in order, moving to the next one of the same list only when a
 * candidate fails at startup (and checkStartup is on). A launch exception counts as
 * exit 1 with its real duration, so a timeout after a long run is not retried.
 * Resolves with {proc, chosen, error, skipped, startTime, endTime}; chosen is null
 * when every candidate failed at startup.
 */
export async function launchWithFallback(candidates, prompt, runDir, workDir, {
  mode = 'write',
  attachment = null,
  allowedTools = [],
  disallowedTools = [],
  approval = [],
  notify = null,
  storeDir = null,
  configPath = null,
  env = {},
  timeoutSeconds = null,
  session = null,
  onCandidateStart = null,
  onSessionId = null,
  onSpawn = null,
  shouldStop = null,
  checkStartup = true,
  launcher = launch,
  clock = () => performance.now(),
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const logPath = path.join(runDir, 'agent.log');
  const answerPath = path.join(runDir, 'answer.md');
  const skipped = [];
  for (const candidate of candidates) {
    const label = formatCandidateLabel(candidate);
    stdout.write(`Chosen candidate: ${label}\n`);
    const offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    const startTime = isoNow();
    const started = clock();
    fs.writeFileSync(answerPath, '', 'utf8');
    const candidateSession = sessionForCandidate(candidate, session);
    try { onCandidateStart?.(candidate, candidateSession); } catch { /* best-effort */ }
    let proc = null;
    let error = null;
    try {
      proc = await launcher(candidate, prompt, runDir, workDir, {
        mode, attachment, allowedTools, disallowedTools, approval, notify, storeDir, configPath, env, timeoutSeconds,
        session: candidateSession,
        onSessionId,
        onSpawn,
      });
    } catch (err) {
      error = err;
      fs.appendFileSync(logPath, `\nLaunch exception: ${err.message}\n`, 'utf8');
    }
    const duration = proc?.duration ?? (clock() - started) / 1000;
    const returncode = proc ? proc.returncode : 1;
    const interrupted = Boolean(proc?.signal) || Boolean(shouldStop?.());
    if (checkStartup && !interrupted) {
      const answer = proc ? fs.readFileSync(answerPath, 'utf8') : null;
      const [failed, reason] = isStartupFailure(returncode, duration, readLogFrom(logPath, offset), answer);
      if (failed) {
        skipped.push({ candidate, reason: `startup failure: ${reason}` });
        const next = candidates[candidates.indexOf(candidate) + 1];
        if (next) stderr.write(`Failed at startup: ${label} (${reason}) -> trying ${formatCandidateLabel(next)}\n`);
        continue;
      }
    }
    return { proc, chosen: candidate, error, skipped, startTime, endTime: isoNow() };
  }
  return { proc: null, chosen: null, error: null, skipped, startTime: null, endTime: null };
}
