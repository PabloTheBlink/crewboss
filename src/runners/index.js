/** CLI runners: build each tool's command and launch it, collecting answer.md and agent.log. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { findBinary } from '../fsutil.js';
import { waitForExit } from '../process.js';
import * as claude from './claude.js';

export const RUNNERS = { claude };
export const TOOLS = new Set(Object.keys(RUNNERS));
export const MODES = new Set(['read', 'write']);

export function getRunner(tool) {
  const runner = RUNNERS[tool];
  if (!runner) throw new Error(`unknown tool '${tool}', expected one of ${[...TOOLS].sort().join(', ')}`);
  return runner;
}

export function buildCommand(candidate, prompt, { runDir, workDir, mode = 'write', attachment = null, allowedTools = [] } = {}) {
  if (!MODES.has(mode)) throw new Error(`invalid mode '${mode}'`);
  return getRunner(candidate.tool).buildCommand(candidate, prompt, { runDir, workDir, mode, attachment, allowedTools });
}

/**
 * Run the candidate's CLI with stdin closed. agent.log gets stdout and stderr;
 * answer.md gets the answer. Resolves with {returncode, duration} (seconds).
 */
export async function launch(candidate, prompt, runDir, workDir, {
  mode = 'write',
  attachment = null,
  allowedTools = [],
  timeoutSeconds = null,
  spawn = nodeSpawn,
  which = findBinary,
  kill = process.kill.bind(process),
} = {}) {
  const runner = getRunner(candidate.tool);
  const binary = which(candidate.tool);
  if (!binary) {
    throw new Error(`Required binary '${candidate.tool}' not found in PATH: ${process.env.PATH ?? ''}`);
  }
  const cmd = buildCommand(candidate, prompt, { runDir, workDir, mode, attachment, allowedTools });
  cmd[0] = binary;

  const answerPath = path.join(runDir, 'answer.md');
  const logFd = fs.openSync(path.join(runDir, 'agent.log'), 'a');
  let answerFd = null;
  try {
    for (const note of runner.warnings(candidate)) fs.writeSync(logFd, `${note}\n`);
    let stdio;
    if (runner.ANSWER_ON_STDOUT) {
      answerFd = fs.openSync(answerPath, 'w');
      stdio = ['ignore', answerFd, logFd];
    } else {
      stdio = ['ignore', logFd, logFd];
    }
    const start = performance.now();
    const child = spawn(cmd[0], cmd.slice(1), { cwd: workDir, stdio, detached: timeoutSeconds != null });
    const returncode = await waitForExit(child, { timeoutSeconds, kill });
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
