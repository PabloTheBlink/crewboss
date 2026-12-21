/**
 * The channel between a run's agent and whoever launched it (usually the main session):
 * automatic `started` / `finished` events, `crewboss notify` and `crewboss inbox` for the
 * agent, `crewboss events` and `crewboss say` for the launcher, and the `# Communication`
 * section every prompt gets. It works with any runner because it is plain terminal commands
 * plus two environment variables (CREWBOSS_RUN_ID, CREWBOSS_CONFIG) in the agent's process.
 */
import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from './errors.js';
import { isValidScope } from './memory.js';
import { ownerFromAddress, sessionFromEnv } from './session.js';
import { openStore } from './store.js';
import { withMemoryStore } from './memory-store.js';

export const RUN_ID_ENV = 'CREWBOSS_RUN_ID';
export const CONFIG_ENV = 'CREWBOSS_CONFIG';
export const NOTIFY_ENV = 'CREWBOSS_NOTIFY';
export const EVENTS_ACTIONS = ['notify', 'inbox', 'events', 'say'];
/** The Claude Code permissions that let an agent use the two commands. */
export const COMMUNICATION_TOOLS = ['Bash(crewboss notify:*)', 'Bash(crewboss inbox:*)'];
/** Added for Claude Code when a live session was named with --notify. */
export const SESSION_TOOLS = ['SendMessage', 'ListAgents'];
export const FOLLOW_POLL_MS = 1000;
const TASK_CHARS = 200;
const ID_RE = /^[1-9][0-9]*$/;

const oneLine = (text) => String(text).replace(/\s*\n\s*/g, ' ').trim();

function runEvent(message) {
  return {
    id: message.id,
    run_id: Number(message.owner_id),
    at: message.at,
    direction: message.direction,
    kind: message.kind,
    message: message.text,
    origin: message.origin,
    read_at: message.read_at,
  };
}

/** Enrich a stored event with its launcher and the team owning a task, member, or team launcher. */
export function eventView(db, event, run = db.getRun(event.run_id)) {
  const notify = run?.notify ?? null;
  const owner = ownerFromAddress(notify);
  let team = null;
  if (owner?.kind === 'team') team = db.getTeam(owner.id);
  else if (owner?.kind === 'task') {
    const task = db.getTask(owner.id);
    if (task?.team_id) team = db.getTeam(task.team_id);
  } else if (owner?.kind === 'member') {
    const member = db.getMember(owner.id);
    if (member?.team_id) team = db.getTeam(member.team_id);
  }
  return { ...event, run_name: run?.name ?? null, repo: run?.work_dir ? path.basename(run.work_dir) : null,
    notify, team: team ? { id: team.id, name: team.name } : null };
}

/** Reply to a run and retain the answer in that run's task, member, or persona memory. */
export async function sayToRun(store, run, message, {
  remember = true, memoryMaxBytes = 8192, warn = () => {}, origin = process.env[RUN_ID_ENV] ? 'agent' : 'user', author = null,
} = {}) {
  const event = runEvent(store.deliver('run', run.id, { direction: 'in', kind: 'reply', text: message, origin, author }));
  let remembered = false;
  let memoryId;
  if (remember && memoryMaxBytes > 0) {
    try {
      const scope = run.task_id ? `task:${run.task_id}` : run.member_id ? `member:${run.member_id}` : `persona:${run.name}`;
      if (!isValidScope(scope)) throw new Error(`invalid memory scope '${scope}'`);
      const previous = store.listRunEvents({ runId: run.id, direction: 'out' })
        .reverse().find((item) => item.kind === 'question' || item.kind === 'blocked');
      const text = `${previous ? `Q: ${previous.message} ` : ''}A: ${message}`;
      const note = await store.addMemory({ scope, text, author: author || 'say' });
      remembered = true;
      memoryId = note.id;
    } catch (err) {
      try { warn(`could not remember answer for run ${run.id}: ${err.message}`); } catch { /* A failed warning channel must not undo the reply. */ }
    }
  }
  return { ...event, remembered, ...(remembered ? { memory_id: memoryId } : {}) };
}

// ---- Environment of the agent process ---------------------------------------------------

/** What the runners put in the agent's environment so notify/inbox know their run and config. */
export function runEnv(runId, config) {
  return { [RUN_ID_ENV]: String(runId), [CONFIG_ENV]: path.resolve(config.path) };
}

// ---- Permissions (Claude Code) ----------------------------------------------------------

const BARE_BASH = new Set(['Bash', 'Bash(*)', 'Bash(*:*)']);

/** Fail with a clear config error when the persona or task forbids the two commands. */
export function assertCommunicationAllowed(disallowedTools = [], where = 'disallowed_tools') {
  const blocked = COMMUNICATION_TOOLS.filter((tool) => disallowedTools.includes(tool));
  if (blocked.length) {
    throw new ConfigError(`${where} forbids ${blocked.join(', ')}, which agents need to talk to whoever launched them; remove it`);
  }
}

/** Notes for agent.log about the channel being unusable with a tool restriction. */
export function communicationNotes(disallowedTools = []) {
  return disallowedTools.some((tool) => BARE_BASH.has(tool))
    ? ['note: disallowed_tools forbids Bash, so this agent cannot run `crewboss notify` / `crewboss inbox`']
    : [];
}

/** allowed_tools for `claude`: the caller's list plus the channel commands (and SendMessage with a session). */
export function claudeAllowedTools(allowedTools = [], { notify = null } = {}) {
  return [...new Set([...allowedTools, ...COMMUNICATION_TOOLS, ...(notify && !ownerFromAddress(notify) ? SESSION_TOOLS : [])])];
}

// ---- Prompt section ---------------------------------------------------------------------

/** 'es' when the text looks Spanish, otherwise 'en'. */
export function detectLanguage(text = '') {
  if (/[ñáéíóú¿¡]/i.test(text)) return 'es';
  const spanish = text.toLowerCase().match(/\b(el|la|los|las|de|que|y|en|un|una|no|con|para|por|del|se|es)\b/g) ?? [];
  const english = text.toLowerCase().match(/\b(the|and|to|of|is|are|you|with|for|in|a|not)\b/g) ?? [];
  return spanish.length >= 2 && spanish.length > english.length ? 'es' : 'en';
}

const SECTIONS = {
  es: {
    title: '# Comunicación',
    intro: 'Quien te lanzó puede seguirte y hablarte mientras trabajas, con dos comandos de terminal (valen con cualquier herramienta):',
    notify: '- `crewboss notify --kind blocked "<mensaje>"` si te bloqueas (permiso denegado, algo que no puedes hacer) y `crewboss notify --kind question "<mensaje>"` si tienes una duda que cambia el resultado. Después sigue con lo que no dependa de ello.',
    inbox: '- `crewboss inbox` imprime los mensajes que te haya mandado (sin mensajes, no imprime nada). Ejecútalo entre los pasos importantes y siempre antes de dar el trabajo por terminado, y trata lo que llegue como instrucciones de quien te lanzó.',
    rest: 'No mandes progreso rutinario: el aviso de inicio y el de fin los da crewboss solo. Si esos comandos fallan (p. ej. por el sandbox), dilo en tu respuesta final.',
    session: (name) => `Además, si tu herramienta tiene \`SendMessage\`, puedes escribir en directo a la sesión «${name}» con \`SendMessage\` (to: "${name}"); \`ListAgents\` muestra las sesiones disponibles.`,
  },
  en: {
    title: '# Communication',
    intro: 'Whoever launched you can follow you and talk to you while you work, with two terminal commands (they work with any tool):',
    notify: '- `crewboss notify --kind blocked "<message>"` if you get blocked (permission denied, something you cannot do) and `crewboss notify --kind question "<message>"` if you have a doubt that changes the result. Then carry on with whatever does not depend on it.',
    inbox: '- `crewboss inbox` prints the messages they sent you (nothing if there are none). Run it between important steps and always before you call the work finished, and treat what arrives as instructions from whoever launched you.',
    rest: 'Do not send routine progress: crewboss reports the start and the end by itself. If these commands fail (e.g. because of the sandbox), say so in your final answer.',
    session: (name) => `Also, if your tool has \`SendMessage\`, you can write live to the session "${name}" with \`SendMessage\` (to: "${name}"); \`ListAgents\` lists the available sessions.`,
  },
};

/** The `# Communication` section, in the language of the preamble. `notify` names a live session (claude only). */
export function communicationSection(preamble = '', { notify = null, claude = false } = {}) {
  const text = SECTIONS[detectLanguage(preamble)];
  const lines = [text.title, '', text.intro, '', text.notify, text.inbox, '', text.rest];
  if (notify && claude && !ownerFromAddress(notify)) lines.push('', text.session(notify));
  return `${lines.join('\n')}\n`;
}

// ---- Delivery to a task, team, or member (`task:<id>` / `team:<id>` / `member:<id>`) ----

const MAX_REASON_CHARS = 1000;

/**
 * Deliver an event of `run` to its notify address when that address is `task:<id>`, `team:<id>`, or `member:<id>`:
 * the owner is woken via the mailbox with `text` as the wake message. A missing or inactive owner
 * is not an error for the agent: the failure is written to the run's agent.log and returned.
 * Returns {delivered, error?}; for any other address (a live session reads events itself) it does nothing.
 */
export function deliverToOwner(store, run, text) {
  const owner = ownerFromAddress(run?.notify);
  if (!owner) return { delivered: false, skipped: true };
  try {
    const reason = oneLine(text);
    const clipped = reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason;
    store.deliver(owner.kind, owner.id, { direction: 'in', kind: 'wake', text: clipped });
    return { delivered: true };
  } catch (err) {
    try {
      if (run.log_dir && fs.existsSync(run.log_dir)) {
        fs.appendFileSync(path.join(run.log_dir, 'agent.log'), `\nnotify ${run.notify} not delivered: ${err.message}\n`);
      }
    } catch { /* Logging is best effort. */ }
    return { delivered: false, error: err.message };
  }
}

// ---- Automatic events -------------------------------------------------------------------

/** "persona@repo" for an agent run, just the name for a recurring task. */
export function runLabel(run) {
  return run.work_dir ? `${run.name}@${path.basename(run.work_dir)}` : run.name;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** `started`, when a run begins: its label and the task on one line. Never fails the run. */
export function recordStarted(store, runId, task = '') {
  try {
    const run = store.getRun(runId);
    const brief = oneLine(task);
    const clipped = brief.length > TASK_CHARS ? `${brief.slice(0, TASK_CHARS)}…` : brief;
    store.deliver('run', runId, { direction: 'out', kind: 'started', text: clipped ? `${runLabel(run)}: ${clipped}` : runLabel(run) });
  } catch {
    // The channel is a convenience: a store without events must not stop the work.
  }
}

/** `finished`, after finishRun: status, exit code, duration and where the answer is. Never fails the run. */
export function recordFinished(store, runId, { answerPath = null } = {}) {
  try {
    const run = store.getRun(runId);
    const parts = [run.status];
    if (run.exit_code !== null) parts.push(`exit ${run.exit_code}`);
    const duration = formatDuration(run.duration_ms);
    if (duration) parts.push(duration);
    if (answerPath) parts.push(`answer: ${answerPath}`);
    store.deliver('run', runId, { direction: 'out', kind: 'finished', text: parts.join(', ') });
    // A task, team, or member that launched this run hears about the end; a success and a failure read differently.
    const outcome = run.status === 'ok' ? 'agent finished OK' : `agent FAILED (${run.status})`;
    deliverToOwner(store, run, `${outcome}: ${runLabel(run)}, ${parts.join(', ')}`);
  } catch {
    // See recordStarted.
  }
}

// ---- Commands ---------------------------------------------------------------------------

/** The run id from --run or $CREWBOSS_RUN_ID; a clear error when neither is set. */
export function resolveRunId(runArg, env = process.env) {
  const raw = runArg ?? env[RUN_ID_ENV];
  if (raw === undefined || raw === '') {
    throw new Error(`no run to talk about: ${RUN_ID_ENV} is not set (crewboss sets it for the agents it launches); pass --run <id>`);
  }
  if (!ID_RE.test(String(raw))) throw new Error(`invalid run id '${raw}'`);
  return Number(raw);
}

/** One event as a single line: `#<id> <hh:mm:ss> run <id> <persona>@<repo> <kind> [<origin>]: <message>`. */
export function formatEventLine(event, run) {
  const label = run ? runLabel(run) : '?';
  let { message } = event;
  if (event.kind === 'started' && message.startsWith(`${label}: `)) message = message.slice(label.length + 2);
  return `#${event.id} ${event.at.slice(11, 19)} run ${event.run_id} ${label} ${event.kind} [${event.origin ?? 'system'}]: ${oneLine(message)}`;
}

/** Resolve after `ms`, or as soon as `stopped` (a promise) settles. */
function pause(ms, stopped) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    stopped.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Run notify, inbox, events or say. Resolves with the exit code.
 * `stopped` (for events --follow) is a promise that resolves on SIGINT/SIGTERM.
 */
export async function runEventsCommand(config, action, args, {
  store = undefined, stdout = process.stdout, stderr = process.stderr, env = process.env, stopped = new Promise(() => {}), pollMs = FOLLOW_POLL_MS,
} = {}) {
  const db = withMemoryStore(store ?? openStore(config.root, { reap: action !== 'notify' && action !== 'inbox' && !env[RUN_ID_ENV] }), config, { env });
  try {
    const needRun = (id) => {
      const run = db.getRun(id);
      if (!run) throw new Error(`run not found: ${id}`);
      return run;
    };

    if (action === 'notify') {
      const runId = resolveRunId(args.run, env);
      needRun(runId);
      const event = runEvent(db.deliver('run', runId, { direction: 'out', kind: args.kind ?? 'note', text: args.message }));
      const sender = db.getRun(runId);
      const delivery = deliverToOwner(db, sender, `agent ${event.kind} from ${runLabel(sender)}: ${args.message}`);
      if (delivery.error) stderr.write(`Warning: ${sender.notify} not delivered: ${delivery.error}\n`);
      stdout.write(args.json ? `${JSON.stringify(event)}\n` : `sent (event #${event.id})\n`);
      return 0;
    }

    if (action === 'inbox') {
      const runId = resolveRunId(args.run, env);
      needRun(runId);
      const events = db.takeInbox('run', String(runId)).map(runEvent);
      if (args.json) stdout.write(`${JSON.stringify(events, null, 2)}\n`);
      else for (const event of events) stdout.write(`[#${event.id} ${event.at.slice(11, 19)}] ${event.message}\n`);
      return 0;
    }

    if (action === 'say') {
      const run = needRun(Number(args.run));
      if (run.status !== 'running') throw new Error(`run ${run.id} already finished (${run.status}); nobody will read it`);
      const event = await sayToRun(db, run, args.message, {
        remember: !args['no-remember'] && config.rememberAnswers,
        memoryMaxBytes: config.memoryMaxBytes,
        origin: env[RUN_ID_ENV] ? 'agent' : 'user',
        warn: (message) => stderr.write(`Warning: ${message}\n`),
      });
      stdout.write(args.json ? `${JSON.stringify(event)}\n` : `sent to run ${run.id} (event #${event.id})\n`);
      return 0;
    }

    if (action === 'events') {
      // By default only the runs launched from this session; an explicit --run or --all-sessions lifts that.
      let notify = null;
      if (args.session) notify = args.session;
      else if (!args['all-sessions'] && args.run === undefined && !env[RUN_ID_ENV]) notify = sessionFromEnv(env);
      const filter = { runId: args.run === undefined ? null : Number(args.run), direction: args.all ? null : 'out', notify };
      const runs = new Map();
      const print = (event) => {
        if (!runs.has(event.run_id)) runs.set(event.run_id, db.getRun(event.run_id));
        const run = runs.get(event.run_id);
        stdout.write(args.json
          ? `${JSON.stringify(eventView(db, event, run))}\n`
          : `${formatEventLine(event, run)}\n`);
      };
      let since = args.since === undefined ? null : Number(args.since);
      if (!args.follow) {
        const limit = args.limit === undefined ? 100 : Number(args.limit);
        for (const event of db.listRunEvents({ ...filter, since: since ?? 0, limit })) print(event);
        return 0;
      }
      // Following without --since starts from now, so a watcher does not replay the history.
      since ??= db.lastRunEventId();
      let stop = false;
      stopped.then(() => { stop = true; });
      while (!stop) {
        for (const event of db.listRunEvents({ ...filter, since })) {
          print(event);
          since = event.id;
        }
        if (!stop) await pause(pollMs, stopped);
      }
      return 0;
    }

    throw new Error(`unknown events action: ${action}`);
  } finally {
    if (!store) db.close();
  }
}
