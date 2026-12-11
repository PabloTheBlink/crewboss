/** CLI runners: build each tool's command, launch it, and fall back within a tier on startup failure. */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { communicationNotes } from '../events.js';
import { findBinary } from '../fsutil.js';
import { formatCandidateLabel } from '../label.js';
import { waitForExit } from '../process.js';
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

export function getRunner(tool) {
  const runner = RUNNERS[tool];
  if (!runner) throw new Error(`unknown tool '${tool}', expected one of ${[...TOOLS].sort().join(', ')}`);
  return runner;
}

export function buildCommand(candidate, prompt, {
  runDir, workDir, storeDir = null, mode = 'write', attachment = null, allowedTools = [], disallowedTools = [], notify = null,
  session = null,
} = {}) {
  if (!MODES.has(mode)) throw new Error(`invalid mode '${mode}'`);
  const resolvedStoreDir = storeDir ?? (
    candidate.tool === 'codex' && mode === 'write' && workDir ? path.dirname(storePath(workDir)) : null
  );
  return getRunner(candidate.tool).buildCommand(candidate, prompt, {
    runDir, workDir, storeDir: resolvedStoreDir, mode, attachment, allowedTools, disallowedTools, notify, session,
  });
}

/** Notes for agent.log: the runner's own warnings plus tool lists it cannot honour. */
export function launchWarnings(candidate, { mode = 'write', allowedTools = [], disallowedTools = [] } = {}) {
  const runner = getRunner(candidate.tool);
  const notes = [...runner.warnings(candidate)];
  const channel = runner.communicationNote(mode);
  if (channel) notes.push(channel);
  if (candidate.tool === 'claude') notes.push(...communicationNotes(disallowedTools));
  if (!runner.SUPPORTS_TOOL_LISTS) {
    if (allowedTools.length) notes.push(`warning: allowed_tools is not supported by ${candidate.tool} and was ignored`);
    if (disallowedTools.length) notes.push(`warning: disallowed_tools is not supported by ${candidate.tool} and was ignored`);
  }
  return notes;
}

/**
 * Run the candidate's CLI with stdin closed. agent.log gets stdout and stderr;
 * answer.md gets the answer. `env` is added to the child's environment (crewboss puts
 * CREWBOSS_RUN_ID and CREWBOSS_CONFIG there for every runner). Resolves with {returncode, duration} (seconds).
 */
export async function launch(candidate, prompt, runDir, workDir, {
  mode = 'write',
  attachment = null,
  allowedTools = [],
  disallowedTools = [],
  notify = null,
  storeDir = null,
  env = {},
  timeoutSeconds = null,
  session = null,
  spawn = nodeSpawn,
  which = findBinary,
  kill = process.kill.bind(process),
} = {}) {
  const runner = getRunner(candidate.tool);
  const binary = which(candidate.tool);
  if (!binary) {
    throw new Error(`Required binary '${candidate.tool}' not found in PATH: ${process.env.PATH ?? ''}`);
  }
  const cmd = buildCommand(candidate, prompt, { runDir, workDir, storeDir, mode, attachment, allowedTools, disallowedTools, notify, session });
  cmd[0] = binary;

  const answerPath = path.join(runDir, 'answer.md');
  const logFd = fs.openSync(path.join(runDir, 'agent.log'), 'a');
  const warn = (message) => {
    try {
      fs.writeSync(logFd, `warning: ${message}\n`);
    } catch {
      try { process.stderr.write(`warning: ${message}\n`); } catch { /* preserve the child's result */ }
    }
  };
  let answerFd = null;
  try {
    for (const note of launchWarnings(candidate, { mode, allowedTools, disallowedTools })) fs.writeSync(logFd, `${note}\n`);
    let stdio;
    if (runner.ANSWER_ON_STDOUT) {
      answerFd = fs.openSync(answerPath, 'w');
      stdio = ['ignore', answerFd, logFd];
    } else {
      stdio = ['ignore', logFd, logFd];
    }
    const start = performance.now();
    const childEnv = withoutSessionCredentials({ ...process.env, ...env });
    let temporaryHome = null;
    let sourceHome = null;
    let originalAuth = null;
    let returncode;
    try {
      if (candidate.tool === 'codex' && childEnv.CREWBOSS_TEMPORARY_CODEX_HOME === '1') {
        delete childEnv.CREWBOSS_TEMPORARY_CODEX_HOME;
        temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-codex-'));
        fs.chmodSync(temporaryHome, 0o700);
        sourceHome = childEnv.CODEX_HOME || path.join(os.homedir(), '.codex');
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
        childEnv.CODEX_HOME = temporaryHome;
      }
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: workDir, stdio, env: childEnv, detached: timeoutSeconds != null,
      });
      returncode = await waitForExit(child, { timeoutSeconds, kill });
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
    const duration = (performance.now() - start) / 1000;
    if (answerFd !== null) {
      fs.closeSync(answerFd);
      answerFd = null;
      // Copy stdout to agent.log so it holds both streams.
      const answer = fs.readFileSync(answerPath, 'utf8');
      if (answer) fs.writeSync(logFd, `\n${answer}`);
    }
    return { returncode, duration };
  } finally {
    if (answerFd !== null) fs.closeSync(answerFd);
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
  notify = null,
  storeDir = null,
  env = {},
  timeoutSeconds = null,
  session = null,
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
    let proc = null;
    let error = null;
    try {
      proc = await launcher(candidate, prompt, runDir, workDir, {
        mode, attachment, allowedTools, disallowedTools, notify, storeDir, env, timeoutSeconds,
        // Sessions only exist for claude; other fallback candidates start fresh.
        session: candidate.tool === 'claude' ? session : null,
      });
    } catch (err) {
      error = err;
      fs.appendFileSync(logPath, `\nLaunch exception: ${err.message}\n`, 'utf8');
    }
    const duration = proc?.duration ?? (clock() - started) / 1000;
    const returncode = proc ? proc.returncode : 1;
    if (checkStartup) {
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
