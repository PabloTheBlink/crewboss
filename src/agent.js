/** The `agent` command: launch one persona on one task and keep a trace of the run. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, parseModelArg, selectCandidates } from './candidates.js';
import { TIER_SIZES } from './config.js';
import { isDir, isFile, writeJson } from './fsutil.js';
import { buildPrompt, loadPersona } from './personas.js';
import { isoNow, newRunDir } from './rundir.js';
import * as runners from './runners/index.js';

/**
 * Load the persona, pick the first usable candidate, launch it in write mode
 * and write prompt.txt, agent.log, answer.md and choice.json. Resolves with the exit code.
 */
export async function runAgent(config, personaName, task, {
  size = null,
  model = null,
  dir = null,
  allowPaid = false,
  dryRun = false,
  attachment = null,
  launch = runners.launch,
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
  const { usable, skipped } = selectCandidates(tier, config.tiers, { allowPaid, forced });
  if (!usable.length) {
    stderr.write(`No usable agent candidate in tier '${tier}':\n`);
    for (const item of skipped) stderr.write(`  - ${formatCandidateLabel(item.candidate)}: ${item.reason}\n`);
    return 1;
  }
  const chosen = usable[0];

  const runDir = newRunDir(path.join(config.logsDir, 'agents', persona.name));
  let prompt = buildPrompt(persona, task, config.root, config.preamble);
  if (attachment && !runners.getRunner(chosen.tool).SUPPORTS_ATTACHMENT) {
    prompt += `\n# Attachment\n\nRead the attached context file: ${attachment}\n`;
  }
  const promptPath = path.join(runDir, 'prompt.txt');
  fs.writeFileSync(promptPath, prompt, 'utf8');
  const choice = { tier, chosen, forced: forced !== null, skipped };

  if (dryRun) {
    writeJson(path.join(runDir, 'choice.json'), { ...choice, dry_run: true });
    stdout.write(`Choice: ${formatCandidateLabel(chosen)} (tier: ${tier})\n`);
    stdout.write(`Prompt: ${promptPath}\n`);
    return 0;
  }

  stdout.write(`Chosen candidate: ${formatCandidateLabel(chosen)}\n`);
  const startTime = isoNow();
  let exitCode;
  try {
    const proc = await launch(chosen, prompt, runDir, workDir, {
      mode: 'write',
      attachment,
      allowedTools: persona.allowedTools,
    });
    exitCode = proc.returncode;
  } catch (err) {
    fs.appendFileSync(path.join(runDir, 'agent.log'), `\nLaunch exception: ${err.message}\n`, 'utf8');
    stderr.write(`agent launch failed: ${err.message}\n`);
    exitCode = 1;
  }
  writeJson(path.join(runDir, 'choice.json'), { ...choice, start_time: startTime, end_time: isoNow(), exit_code: exitCode });
  stdout.write(`Answer: ${path.join(runDir, 'answer.md')}\n`);
  return exitCode;
}
