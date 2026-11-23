/** The `agent` command: launch one persona on one task and keep a trace of the run. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, parseModelArg, selectCandidates } from './candidates.js';
import { TIER_SIZES } from './config.js';
import { isDir, isFile, writeJson } from './fsutil.js';
import { buildPrompt, loadPersona } from './personas.js';
import { makeQuotaChecker } from './quota.js';
import { newRunDir } from './rundir.js';
import * as runners from './runners/index.js';

function printSkipped(stderr, header, skipped) {
  stderr.write(`${header}\n`);
  for (const item of skipped) stderr.write(`  - ${formatCandidateLabel(item.candidate)}: ${item.reason}\n`);
}

/**
 * Load the persona, choose candidates (paid filter, quota), launch in write mode with
 * fallback within the tier, and write prompt.txt, agent.log, answer.md and choice.json.
 * A forced --model is never retried. Resolves with the exit code.
 */
export async function runAgent(config, personaName, task, {
  size = null,
  model = null,
  dir = null,
  allowPaid = false,
  dryRun = false,
  attachment = null,
  launch = runners.launch,
  quota = undefined,
  clock = undefined,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const persona = loadPersona(personaName, config.personasDir, config.root);
  const workDir = path.resolve(config.root, dir || persona.dir);
  if (!isDir(workDir)) throw new Error(`working directory not found: ${workDir}`);
  const tier = size || persona.size;
  if (!TIER_SIZES.includes(tier)) throw new Error(`invalid size: '${tier}'`);
  if (attachment && !isFile(attachment)) throw new Error(`attachment not found: ${attachment}`);

  const forced = model ? parseModelArg(model) : null;
  const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
  const { usable, skipped } = await selectCandidates(tier, config.tiers, {
    allowPaid, forced, quota: check, warn: (message) => stderr.write(`${message}\n`),
  });
  if (!usable.length) {
    printSkipped(stderr, `No usable agent candidate in tier '${tier}':`, skipped);
    return 1;
  }

  const runDir = newRunDir(path.join(config.logsDir, 'agents', persona.name));
  let prompt = buildPrompt(persona, task, config.root, config.preamble);
  if (attachment) prompt += `\n# Attachment\n\nRead the attached context file: ${attachment}\n`;
  const promptPath = path.join(runDir, 'prompt.txt');
  fs.writeFileSync(promptPath, prompt, 'utf8');
  const choiceFile = path.join(runDir, 'choice.json');
  const base = { tier, forced: forced !== null };

  if (dryRun) {
    writeJson(choiceFile, { ...base, chosen: usable[0], skipped, dry_run: true });
    stdout.write(`Choice: ${formatCandidateLabel(usable[0])} (tier: ${tier})\n`);
    stdout.write(`Prompt: ${promptPath}\n`);
    return 0;
  }

  const result = await runners.launchWithFallback(usable, prompt, runDir, workDir, {
    mode: 'write',
    attachment,
    allowedTools: persona.allowedTools,
    checkStartup: !forced,
    launcher: launch,
    clock,
    stdout,
    stderr,
  });
  const allSkipped = [...skipped, ...result.skipped];

  if (!result.chosen) {
    writeJson(choiceFile, { ...base, chosen: null, skipped: allSkipped, exit_code: 1 });
    printSkipped(stderr, `No usable agent candidate left in tier '${tier}':`, allSkipped);
    return 1;
  }
  let exitCode;
  if (result.error) {
    stderr.write(`agent launch failed: ${result.error.message}\n`);
    exitCode = 1;
  } else {
    exitCode = result.proc.returncode;
  }
  writeJson(choiceFile, {
    ...base,
    chosen: result.chosen,
    skipped: allSkipped,
    start_time: result.startTime,
    end_time: result.endTime,
    exit_code: exitCode,
  });
  stdout.write(`Answer: ${path.join(runDir, 'answer.md')}\n`);
  return exitCode;
}
