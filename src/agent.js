/** The `agent` command: launch one persona on one task and keep a trace of the run. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, parseModelArg } from './candidates.js';
import { TIER_SIZES } from './config.js';
import {
  communicationSection, NOTIFY_ENV, recordStarted, runEnv,
} from './events.js';
import { isDir, isFile, writeJson } from './fsutil.js';
import { agentScopes, memorySection } from './memory.js';
import { buildPrompt, loadConfiguredPersona, PERSONA_MODES } from './personas.js';
import { makeQuotaChecker } from './quota.js';
import { assertRoundCommunication, beginRound, finishRound, launchRound, selectRoundCandidates, skippedReasons, writeRoundPrompt } from './round.js';
import * as runners from './runners/index.js';
import { openStore, storePath } from './store.js';

function printSkipped(stderr, header, skipped) {
  stderr.write(`${header}\n`);
  for (const item of skipped) stderr.write(`  - ${formatCandidateLabel(item.candidate)}: ${item.reason}\n`);
}

/** Quote an argument for display only (the command is never run through a shell). */
const shellQuote = (arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);

const skippedLine = (item) => {
  const reason = item.reason === 'paid model not allowed without --allow-paid' ? 'paid; use --allow-paid' : item.reason;
  return `Skipped: ${formatCandidateLabel(item.candidate)} (${reason})\n`;
};

/**
 * Load the persona, choose candidates (paid filter, quota), launch in the persona's mode
 * (write by default; `mode` overrides it) with
 * fallback within the tier, and write prompt.txt, agent.log, answer.md and choice.json.
 * A forced --model is never retried. Every invocation is recorded in the local history.
 * Resolves with the exit code.
 */
export async function runAgent(config, personaName, task, {
  member = null,
  size = null,
  mode = null,
  model = null,
  dir = null,
  allowPaid = false,
  dryRun = false,
  runId = null,
  attachment = null,
  notify = process.env[NOTIFY_ENV] || null,
  notifySource = null,
  launch = runners.launch,
  quota = undefined,
  clock = undefined,
  store = undefined,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const history = store ?? openStore(config.root);
  try {
    const memberRow = member ? history.getMember(member) : null;
    if (member && !memberRow) throw new Error(`member not found: ${member}`);
    const effectivePersonaName = personaName ?? memberRow?.role ?? null;
    const persona = effectivePersonaName
      ? loadConfiguredPersona(config, effectivePersonaName, { runMode: mode ?? memberRow?.mode ?? null })
      : {
        name: memberRow.name, mod: null, skillsRoot: config.root, size: 'medium', mode: 'write',
        skills: [], preflight: [], dir: '.', allowedTools: [], disallowedTools: [], body: '',
      };
    const workDir = path.resolve(config.root, dir || persona.dir);
    if (!isDir(workDir)) throw new Error(`working directory not found: ${workDir}`);
    const runMode = mode || memberRow?.mode || persona.mode;
    if (!PERSONA_MODES.includes(runMode)) throw new Error(`invalid mode: '${runMode}'`);
    const preflightRequired = runMode === 'write' && persona.preflight.length > 0;
    const tier = size || memberRow?.size || persona.size;
    if (!TIER_SIZES.includes(tier)) throw new Error(`invalid size: '${tier}'`);
    if (attachment && !isFile(attachment)) throw new Error(`attachment not found: ${attachment}`);
    const forced = model ? parseModelArg(model) : null;
    const runName = memberRow ? memberRow.name : persona.name;
    const logSlug = effectivePersonaName ? persona.name : memberRow.id;
    const memberId = memberRow?.id ?? null;

    const check = quota === undefined ? makeQuotaChecker(config.quota, config.root) : quota;
    const { usable, skipped } = await selectRoundCandidates(config, { tier,
      allowPaid, forced, quota: check, warn: (message) => stderr.write(`${message}\n`),
    });
    if (!usable.length) {
      const { id } = beginRound(history, { kind: 'agent', name: runName, memberId, runId, dryRun, workDir, notify, preflightRequired });
      finishRound(history, id, { status: 'skipped', exitCode: 1, summary: `No usable agent candidate: ${skippedReasons(skipped)}` }, { event: true });
      printSkipped(stderr, `No usable agent candidate in tier '${tier}':`, skipped);
      return 1;
    }

    const { id, runDir } = beginRound(history, { kind: 'agent', name: runName, memberId,
      base: path.join(config.logsDir, 'agents', logSlug), runId, dryRun, workDir, notify, preflightRequired });
    const scopes = memberRow
      ? ['global', `member:${memberRow.id}`, ...(memberRow.team_id ? [`team:${memberRow.team_id}`] : []), ...(effectivePersonaName ? [`persona:${persona.name}`] : [])]
      : agentScopes(persona.name);
    const memory = memorySection(history, scopes, config.memoryMaxBytes);
    const communication = communicationSection(config.preamble, { notify, claude: usable[0].tool === 'claude' });
    let prompt = buildPrompt(persona, task, config.root, config.preamble, memory, communication, runMode);
    if (attachment) prompt += `\n# Attachment\n\nRead the attached context file: ${attachment}\n`;
    const promptPath = path.join(runDir, 'prompt.txt');
    const choiceFile = path.join(runDir, 'choice.json');
    const base = { tier, mode: runMode, forced: forced !== null };
    const toolLists = { allowedTools: persona.allowedTools, disallowedTools: persona.disallowedTools, notify };
    try {
      assertRoundCommunication(usable, persona.disallowedTools, `persona '${persona.name}' disallowed_tools`);
      writeRoundPrompt(runDir, prompt);
    }
    catch (err) { finishRound(history, id, { status: 'error', exitCode: 1, summary: err.message }); throw err; }
    /** Close the run in the history and tell the channel (not for dry runs, which launch nothing). */
    const finish = (fields, answerPath = null) => {
      finishRound(history, id, fields, { answerPath, event: true });
    };

    if (dryRun) {
      writeJson(choiceFile, { ...base, chosen: usable[0], skipped, dry_run: true });
      finishRound(history, id, { status: 'ok', tool: usable[0].tool, model: usable[0].model, exitCode: 0, summary: 'dry run' });
      const storeDir = path.dirname(storePath(config.root));
      const command = runners.buildCommand(usable[0], '<prompt>', { runDir, workDir, storeDir, mode: runMode, attachment, ...toolLists });
      for (const item of skipped) stdout.write(skippedLine(item));
      if (memberRow) stdout.write(`Member: ${memberRow.name} (${memberRow.id})\n`);
      stdout.write(`Choice: ${formatCandidateLabel(usable[0])} (tier: ${tier})\n`);
      stdout.write(`Mode: ${runMode}\n`);
      if (notify) stdout.write(`Notify: ${notify}${notifySource ? ` (from ${notifySource})` : ''}\n`);
      stdout.write(`Prompt: ${promptPath}\n`);
      stdout.write(`Command: ${command.map(shellQuote).join(' ')}\n`);
      return 0;
    }

    recordStarted(history, id, task);
    for (const item of skipped) stderr.write(skippedLine(item));
    let result;
    try {
      result = await launchRound({ candidates: usable, prompt, runDir, workDir, options: {
        mode: runMode,
        storeDir: path.dirname(storePath(config.root)),
        attachment,
        ...toolLists,
        env: runEnv(id, config),
        checkStartup: !forced,
        launcher: launch,
        clock,
        stdout,
        stderr,
      } });
    } catch (err) {
      finish({ status: 'error', exitCode: 1, summary: err.message });
      throw err;
    }
    const allSkipped = [...skipped, ...result.skipped];

    if (!result.chosen) {
      writeJson(choiceFile, { ...base, chosen: null, skipped: allSkipped, exit_code: 1 });
      finish({ status: 'error', exitCode: 1, summary: `No usable agent candidate left: ${skippedReasons(allSkipped)}` });
      printSkipped(stderr, `No usable agent candidate left in tier '${tier}':`, allSkipped);
      return 1;
    }
    let exitCode;
    let summary = '';
    if (result.error) {
      stderr.write(`agent launch failed: ${result.error.message}\n`);
      exitCode = 1;
      summary = result.error.message;
    } else {
      exitCode = result.proc.returncode;
      // A forced model has no fallback, but an empty answer must still fail the run.
      if (forced && exitCode === 0) {
        const answer = result.answer;
        const log = fs.existsSync(path.join(runDir, 'agent.log'))
          ? fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8') : '';
        if (!answer.trim() || /no output produced/i.test(log)) {
          summary = !answer.trim() ? 'empty answer' : 'no output produced';
          stderr.write(`agent produced no usable answer: ${summary}\n`);
          exitCode = 1;
        }
      }
    }
    writeJson(choiceFile, {
      ...base,
      chosen: result.chosen,
      skipped: allSkipped,
      start_time: result.startTime,
      end_time: result.endTime,
      exit_code: exitCode,
    });
    finish({
      status: exitCode === 0 ? 'ok' : 'error',
      tool: result.chosen.tool,
      model: result.chosen.model,
      exitCode,
      summary: summary || (exitCode === 0 ? '' : `agent exited ${exitCode}`),
    }, path.join(runDir, 'answer.md'));
    stdout.write(`Answer: ${path.join(runDir, 'answer.md')}\n`);
    return exitCode;
  } finally {
    if (!store) history.close();
  }
}
