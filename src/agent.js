/** The `agent` command: launch one persona (or member) on one task through the shared round pipeline. */
import fs from 'node:fs';
import path from 'node:path';

import { formatCandidateLabel, parseModelArg } from './candidates.js';
import { TIER_SIZES } from './config.js';
import { communicationSection, NOTIFY_ENV, runEnv } from './events.js';
import { isDir, isFile, writeJson } from './fsutil.js';
import { agentScopes, memorySection } from './memory.js';
import { buildPrompt, loadConfiguredPersona, PERSONA_MODES } from './personas.js';
import { executeRound, finishRound, skippedReasons } from './round.js';
import * as runners from './runners/index.js';
import { mergeApprovalPatterns } from './runners/patterns.js';
import { openStore, storePath } from './store.js';
import { withMemoryStore } from './memory-store.js';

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
 * Load the persona (or member), choose candidates (paid filter, quota), launch in the persona's mode
 * (write by default; `mode` overrides it) with fallback within the tier through executeRound.
 * A forced --model is never retried. Every invocation is recorded in the local history.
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
  parentRunId = null,
  resumeSession = null,
  steer = false,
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
  const history = withMemoryStore(store ?? openStore(config.root), config);
  try {
    const memberRow = member ? history.getMember(member) : null;
    if (member && !memberRow) throw new Error(`member not found: ${member}`);
    const effectivePersonaName = personaName ?? memberRow?.role ?? null;
    let persona;
    if (effectivePersonaName) {
      try {
        persona = loadConfiguredPersona(config, effectivePersonaName, { runMode: mode ?? memberRow?.mode ?? null });
      } catch (err) {
        if (!steer && !resumeSession) throw err;
        persona = {
          name: effectivePersonaName, mod: null, preflightRoot: config.root, size: 'medium', mode: 'write',
          skills: [], preflight: [], dir: '.', allowedTools: [], disallowedTools: [], approval: [], body: '',
        };
      }
    } else {
      persona = {
        name: memberRow.name, mod: null, preflightRoot: config.root, size: 'medium', mode: 'write',
        skills: [], preflight: [], dir: '.', allowedTools: [], disallowedTools: [], approval: [], body: '',
      };
    }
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
    const base = { tier, mode: runMode, forced: forced !== null };
    const approval = mergeApprovalPatterns(config.policy?.approval, persona.approval, memberRow?.approval);
    const toolLists = {
      allowedTools: persona.allowedTools,
      disallowedTools: persona.disallowedTools,
      approval,
      notify,
      configPath: config.path,
    };

    if (parentRunId !== null && runId === null) {
      const owner = notify ?? `run:${parentRunId}`;
      const queuedId = history.reserveQueuedAgent({
        name: runName,
        task,
        options: {
          persona: effectivePersonaName,
          ...(member ? { member } : {}),
          ...(size ? { size } : {}),
          ...(mode ? { mode } : {}),
          ...(model ? { model } : {}),
          ...(dir ? { dir } : {}),
          ...(allowPaid ? { allowPaid: true } : {}),
          ...(dryRun ? { dryRun: true } : {}),
          ...(attachment ? { attachment } : {}),
          ...(resumeSession ? { resumeSession } : {}),
        },
        notify: owner,
        workDir,
        dryRun,
        preflightRequired,
        memberId,
      });
      stdout.write(`queued agent run ${queuedId}\n`);
      return 0;
    }

    return await executeRound(config, {
      kind: 'agent',
      name: runName,
      ownerLabel: `agent ${runName}`,
      logBase: path.join(config.logsDir, 'agents', logSlug),
      runId,
      steer,
      ownerIds: { memberId },
      workDir,
      mode: runMode,
      selection: { tier, forced, allowPaid },
      allowedTools: persona.allowedTools,
      disallowedTools: persona.disallowedTools,
      approval,
      toolsWhere: `persona '${persona.name}' disallowed_tools`,
      notify,
      preflightRequired,
      checkStartup: !forced && !resumeSession,
      startedMessage: task,
      env: (id) => runEnv(id, config),
      onNoCandidates: (skipped, errStream) => printSkipped(errStream, `No usable agent candidate in tier '${tier}':`, skipped),
      prepare: async ({ db, usable }) => {
        if (resumeSession) {
          const sid = typeof resumeSession === 'string' ? resumeSession : resumeSession.id;
          const tool = (typeof resumeSession === 'object' ? resumeSession.tool : null) ?? forced?.tool ?? usable[0]?.tool ?? null;
          let prompt = task;
          if (attachment) prompt += `\n# Attachment\n\nRead the attached context file: ${attachment}\n`;
          return { prompt, attachment, session: { id: sid, resume: true, tool } };
        }
        const scopes = memberRow
          ? ['global', `member:${memberRow.id}`, ...(memberRow.team_id ? [`team:${memberRow.team_id}`] : []), ...(effectivePersonaName ? [`persona:${persona.name}`] : [])]
          : agentScopes(persona.name);
        const memory = await memorySection(db, scopes, config.memoryMaxBytes);
        const communication = communicationSection(config.preamble, { notify, claude: usable[0].tool === 'claude' });
        let prompt = buildPrompt(persona, task, config.root, config.preamble, memory, communication, runMode);
        if (attachment) prompt += `\n# Attachment\n\nRead the attached context file: ${attachment}\n`;
        return { prompt, attachment };
      },
      onDryRun: ({ db, runId: id, runDir, usable, skipped, session: drySession, stdout: out }) => {
        const promptPath = path.join(runDir, 'prompt.txt');
        writeJson(path.join(runDir, 'choice.json'), { ...base, chosen: usable[0], skipped, dry_run: true });
        finishRound(db, id, { status: 'ok', tool: usable[0].tool, model: usable[0].model, exitCode: 0, summary: 'dry run' });
        const storeDir = path.dirname(storePath(config.root));
        const command = runners.buildCommand(usable[0], '<prompt>', { runDir, workDir, storeDir, mode: runMode, attachment, session: drySession, ...toolLists });
        for (const item of skipped) out.write(skippedLine(item));
        if (memberRow) out.write(`Member: ${memberRow.name} (${memberRow.id})\n`);
        out.write(`Choice: ${formatCandidateLabel(usable[0])} (tier: ${tier})\n`);
        out.write(`Mode: ${runMode}\n`);
        if (notify) out.write(`Notify: ${notify}${notifySource ? ` (from ${notifySource})` : ''}\n`);
        out.write(`Prompt: ${promptPath}\n`);
        out.write(`Command: ${command.map(shellQuote).join(' ')}\n`);
        return 0;
      },
      beforeLaunch: ({ skipped, stderr: errStream }) => {
        for (const item of skipped) errStream.write(skippedLine(item));
      },
      afterAgentRun: ({ db, runId: id, runDir, result, metrics = {}, skipped, stdout: out, stderr: errStream }) => {
        const choiceFile = path.join(runDir, 'choice.json');
        const allSkipped = [...skipped, ...result.skipped];
        if (!result.chosen) {
          writeJson(choiceFile, { ...base, chosen: null, skipped: allSkipped, exit_code: 1 });
          finishRound(db, id, { status: 'error', exitCode: 1, summary: `No usable agent candidate left: ${skippedReasons(allSkipped)}` }, { event: true });
          printSkipped(errStream, `No usable agent candidate left in tier '${tier}':`, allSkipped);
          return 1;
        }
        let exitCode;
        let summary = '';
        if (result.error) {
          errStream.write(`agent launch failed: ${result.error.message}\n`);
          exitCode = 1;
          summary = result.error.message;
        } else {
          exitCode = result.proc.returncode;
          if (forced && exitCode === 0) {
            const answer = result.answer;
            const log = fs.existsSync(path.join(runDir, 'agent.log'))
              ? fs.readFileSync(path.join(runDir, 'agent.log'), 'utf8') : '';
            if (!answer.trim() || /no output produced/i.test(log)) {
              summary = !answer.trim() ? 'empty answer' : 'no output produced';
              errStream.write(`agent produced no usable answer: ${summary}\n`);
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
          ...(metrics.sessionId ? { session_id: metrics.sessionId } : {}),
        });
        const answerPath = path.join(runDir, 'answer.md');
        finishRound(db, id, {
          status: exitCode === 0 ? 'ok' : 'error',
          tool: result.chosen.tool,
          model: result.chosen.model,
          exitCode,
          summary: summary || (exitCode === 0 ? '' : `agent exited ${exitCode}`),
          ...metrics,
        }, { event: true, answerPath });
        out.write(`Answer: ${answerPath}\n`);
        return exitCode;
      },
    }, { store: history, dryRun, launch, quota, clock, stdout, stderr });
  } finally {
    if (!store) history.close();
  }
}
