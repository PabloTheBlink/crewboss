/** Prompt builders and conversation formatting for recurring tasks, members, and teams. */
import fs from 'node:fs';
import path from 'node:path';

import { detectLanguage } from './events.js';
import { describeConfiguredPersonas } from './personas.js';
import { formatOpenTasks } from './reports.js';
import { skillsSection } from './skills.js';

export const RECENT_MESSAGE_LIMIT = 10;
const CONVERSATION_BYTES = 4096;
const INLINE_COLLECT_BYTES = 60_000;
const TRUNCATED = ' [truncated]';

export function messageStyle(policy = {}) {
  const max = policy.messageMaxChars ?? 200;
  const count = policy.maxMessagesPerTurn ?? 1;
  return `# How to write messages\n\nWrite like a person in a chat: use 1–2 short sentences per message, put the most important thing first, and use plain text (no headings, bold, bullet lists, file paths, or commit IDs unless the user asks). Each message: at most ${max} characters, 1–2 sentences, no lists, at most one number unless the user asked for numbers. Details only when asked. Send at most ${numberWord(count)} message${count === 1 ? '' : 's'} per turn unless the user asked several things. If there is more detail, offer it in one sentence and give it only when asked. Every question to the user must stand on its own: state what is being decided, the concrete options, and your recommendation. Never refer only to "this" or "este criterio" without naming the decision. Honor the user's PREFERENCE notes about what to report within this length rule. Put the detailed account in summary, actions, and findings (stored and shown in the activity view), not in messages.`;
}

/** How to write a numeric policy value as the sentence read today (e.g. "one" for 1). */
function numberWord(n) {
  return n === 1 ? 'one' : String(n);
}

const FRAME_TOP = `# Recurring task

You own this task over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes.
After every run in which you did something or learned something new, send ONE short message with what you did, what you found (with numbers when you have them), and what you will do next. Stay silent only when nothing happened. The user's stated preferences about how often or how much to report override this; record them in memory with a note starting PREFERENCE: and follow them.`;

function taskApprovalFrame({ adaptive = true, allowDone = true, defaultNextCheckMinutes = 1440 } = {}) {
  const nextCheckField = adaptive ? `,"next_check_in_minutes":${defaultNextCheckMinutes}` : '';
  const statusGuidance = allowDone ? 'Use status done only when the goal is complete. ' : '';
  const cadenceGuidance = adaptive
    ? 'Choose the shortest interval in which you can make useful progress (keep working on the next actions instead of waiting for new metrics); use long waits only when you are blocked on something that changes slowly.'
    : 'This task runs on a fixed cadence; you do not need to set next_check_in_minutes.';
  return `Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory with a note starting APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.
End your answer with ONE fenced \`\`\`json block containing:
{"summary":"...","actions":["..."],"digest":"rolling conversation summary"${nextCheckField},"status":"active","memory":["durable lesson or preference"],"messages":["optional message"],"question":"optional question","findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}]}
Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.
${statusGuidance}${cadenceGuidance}
Actions, memory, findings, messages, and question are optional. Omit them when empty or when there is nothing to send or ask.
`;
}

export function localDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function localTimeHHMM(date = new Date()) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function isBriefDue(team, now = new Date()) {
  if (!team?.brief_at || team.paused_at) return false;
  const today = localDateString(now);
  if (team.last_brief_on && team.last_brief_on >= today) return false;
  return localTimeHHMM(now) >= team.brief_at;
}

function clipUtf8(value, bytes) {
  if (Buffer.byteLength(value) <= bytes) return value;
  const limit = Math.max(0, bytes - Buffer.byteLength(TRUNCATED));
  let result = '';
  for (const char of value) {
    if (Buffer.byteLength(result + char) > limit) break;
    result += char;
  }
  return result + TRUNCATED;
}

function clipChars(value, maxChars) {
  const chars = Array.from(value ?? '');
  return chars.length <= maxChars ? value : `${chars.slice(0, maxChars - TRUNCATED.length).join('')}${TRUNCATED}`;
}

function formatRunActions(actions) {
  return Array.isArray(actions) ? actions.join('; ') : '';
}

function conversationLines(messages, unread, speaker = 'Task', digest = '') {
  const headingBytes = Buffer.byteLength(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n\nUnread user messages (newest last):\n`);
  const budget = Math.max(0, CONVERSATION_BYTES - headingBytes);
  const recent = messages.slice(-RECENT_MESSAGE_LIMIT).map((m) =>
    clipUtf8(`- #${m.id} ${m.at} ${m.direction === 'in' ? (m.author ?? 'User') : speaker} (${m.kind}): ${m.text}`, budget));
  const freshPrefixes = unread.map((m) => `- #${m.id} ${m.author ? `${m.author}: ` : ''}`);
  const fresh = unread.map((m, i) => clipUtf8(`${freshPrefixes[i]}${m.text}`, budget));
  const size = () => Buffer.byteLength(`${recent.join('\n')}\n${fresh.join('\n')}`);
  while (size() > budget && recent.length > 1) recent.shift();
  if (size() > budget && recent.length) {
    recent[0] = clipUtf8(recent[0], Math.max(40, budget - Buffer.byteLength(fresh.join('\n')) - 1));
    if (size() > budget) recent.shift();
  }
  // Every unread message remains present, even when its text needs shortening.
  while (size() > budget && fresh.length) {
    const index = fresh.reduce((best, line, i) => (Buffer.byteLength(line) > Buffer.byteLength(fresh[best]) ? i : best), 0);
    const current = fresh[index];
    const marker = current.endsWith(TRUNCATED) ? '' : TRUNCATED;
    const prefix = freshPrefixes[index];
    const minimum = Buffer.byteLength(prefix + TRUNCATED);
    if (Buffer.byteLength(current) <= minimum) break;
    fresh[index] = clipUtf8(marker ? current : current.slice(0, -TRUNCATED.length),
      Math.max(minimum, Math.floor(Buffer.byteLength(current) / 2)));
  }
  return { recent: recent.join('\n'), fresh: fresh.join('\n') };
}

export function formatWakeReasons(reasons) {
  if (!reasons?.length) return '';
  if (reasons.length === 1) return `Te han despertado antes de tiempo: ${reasons[0]}`;
  return `Te han despertado antes de tiempo (${reasons.length} avisos):\n${reasons.map((r) => `- ${r}`).join('\n')}`;
}

const defaultBriefText = (maxChars) => `Use the unread task and member updates and recent runs to send ONE concise message within the ${maxChars}-character rule. Mention the most relevant completed work, progress, or decision needed; omit minor details.`;

const ROUND_KIND_TEXT = {
  en: {
    deep: '# Round type: deep\n\nThis is a deep round. Besides the routine sweep, pick ONE issue and exhaust it: dig until you know the cause or can rule it out. Write in your report what you looked at, even if it ends in nothing.',
    sweep: '# Round type: quick sweep\n\nThis is a quick sweep round. Be fast: do the sweep and whatever can be verified directly, and do NOT get into long investigations; a deep round comes every hour.',
  },
  es: {
    deep: '# Tipo de ronda: profunda\n\nEsta es una ronda profunda. Además del barrido, coge UN asunto y agótalo: investiga hasta saber la causa o poder descartarlo. Escribe en tu informe lo que hayas mirado, aunque acabe en nada.',
    sweep: '# Tipo de ronda: barrido rápido\n\nEsta es una ronda de barrido rápido. Sé rápida: haz el barrido y lo verificable, y NO te metas en investigaciones largas; cada hora llega una ronda profunda.',
  },
};

/** The prompt line that tells the agent which kind of round it got ('deep', 'sweep' or null for no line). */
export function roundKindSection(preamble, kind, policy = {}) {
  if (!kind) return '';
  const override = policy.deepRoundText;
  const table = override ? {
    en: { ...ROUND_KIND_TEXT.en, ...(override.en ?? {}) },
    es: { ...ROUND_KIND_TEXT.es, ...(override.es ?? {}) },
  } : ROUND_KIND_TEXT;
  return table[detectLanguage(preamble)][kind];
}

function agentsSection(config) {
  const agents = describeConfiguredPersonas(config).filter((p) => !p.error).slice(0, 20);
  if (!agents.length) return null;
  const lines = agents.map((p) => {
    const description = p.description.replace(/^[#\s]+/, '');
    const short = description.length > 100 ? `${description.slice(0, 99).trimEnd()}…` : description;
    return `- ${p.name}: ${short}`;
  });
  return `# Agents\n\n${lines.join('\n')}\n\nWhen a task matches an agent's speciality (code, design, content, etc.), launch it with \`crewboss agent <name> "<task with all context it needs>"\` instead of doing the work yourself; tell the user in one short message and check the result in a later round. Do the work yourself only when it is quick or no agent fits.`;
}

function unansweredUserQuestions(messages = []) {
  const lastUserMessageId = messages.reduce((latest, message) =>
    message.direction === 'in' && message.origin === 'user' ? Math.max(latest, Number(message.id) || 0) : latest, 0);
  const seen = new Set();
  return messages.filter((message) => {
    if (message.direction !== 'out' || message.kind !== 'question' || Number(message.id) <= lastUserMessageId) return false;
    const key = String(message.text).toLowerCase().replace(/\s+/g, ' ').trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pendingQuestionsSection(questions = []) {
  if (!questions.length) return null;
  const lines = questions.map((question) => `- ${question.at}: ${String(question.text).replace(/\s+/g, ' ').trim()}`);
  return `# Pending user questions\n\n${lines.join('\n')}\n\nDo not ask again a question that is already pending. At most send one reminder per pending question in any 24-hour period. If the user has not answered yet, wait rather than repeating the question.`;
}

function teamFrame(team, lead = null, policy = {}, pendingQuestions = []) {
  const leadName = lead?.name ?? team.name;
  const heartbeat = policy.heartbeatMinutes ?? 180;
  const maxMessages = policy.maxMessagesPerTurn ?? 1;
  const routed = policy.coordinatorTeam && policy.coordinatorTeam !== team.name;
  const parts = [
    `# Team: ${team.name}`,
    `You are ${leadName}, lead of team ${team.name}. You own recurring tasks and ${routed ? `send proactive updates to the lead of ${policy.coordinatorTeam}` : 'talk directly to the user in natural language'}. Manage your team toward its goal instead of doing all the work yourself: delegate to members, create or adjust tasks, and report only results and decisions.`,
  ];
  const pending = pendingQuestionsSection(pendingQuestions);
  if (pending) parts.push(pending);
  if (team.goal?.trim()) {
    parts.push(`Your team's goal: ${team.goal.trim()}`);
  }
  const metricWatch = team.watches?.find((w) => w.metric);
  if (metricWatch) {
    parts.push(`Your team's metric is "${metricWatch.name}": latest ${metricWatch.last_output ?? 'none yet'}${metricWatch.previous_output !== undefined && metricWatch.previous_output !== null ? ` (previous: ${metricWatch.previous_output})` : ''}. When a member has no open task, or this metric is not moving, create or reassign a task with a clear outcome.`);
  }
  if (team.rules?.trim()) {
    parts.push(`# Rules\n\n${team.rules.trim()}\n\nAlways follow these rules above any general guidance below.`);
  }
  if (policy.coordinatorTeam === team.name) {
    parts.push('You are the only voice to the user for proactive team updates. Merge what other teams report into one useful message. Group questions that need the user into one message and name each team. When relaying a question, include the decision, concrete options, and recommendation so it stands on its own. Answer a team’s question yourself when you can. Send only results that matter and decisions the user must make.');
  } else if (policy.coordinatorTeam) {
    parts.push(`Proactive messages and questions from this team go to the lead of ${policy.coordinatorTeam}. Summarize useful results for that lead; answer the user directly when they write in this team's thread.`);
  }
  if (policy.opsTeam === team.name) {
    parts.push(`Review internal retry errors and escalate only important failures${policy.coordinatorTeam ? ` through the lead of ${policy.coordinatorTeam}` : ''}.`);
  }
  parts.push([
    messageStyle(policy),
    'Answer every unread user message now; always send at least one item in messages back when replying to the user.',
    `You are the single voice for your team. Relay every concrete result ${routed ? 'to the coordinator' : 'to the user'} in ONE short sentence: something published or shipped, a metric that moved, money, a blocker, or a decision needed. Merge several updates into one message. Stay silent only in rounds with no result. Send at most ${numberWord(maxMessages)} proactive (unprompted) message${maxMessages === 1 ? '' : 's'} per team round.`,
    'Decide what to do: answer from what you know, create or adjust a recurring task, hand work to a team member, launch an agent, manage tasks, or remember a preference.',
    'As lead, run a daily review on your own schedule (see the metric, tasks, and member updates below) and plan ahead: if a member has no open task, or the metric is not moving, create or reassign a task through the commands below instead of waiting to be asked.',
    'You can manage your team, recurring tasks, and tools with the crewboss CLI available on PATH (CREWBOSS_CONFIG is already set):',
    `- crewboss task add "<title>" --member "${leadName}" (--every N | --schedule "<OnCalendar>" | --adaptive) [--goal "..."] [--mode read|write] [--size S] [--project P]`,
    '- crewboss task add "<clear outcome>" --project <project> --member <teammate>  (assign one-off work to an idle member)',
    `- crewboss task list --recurring --member "${leadName}"`,
    '- crewboss task show|update|pause|resume|rm <id>',
    '- crewboss task say <id> "<text>"',
    '- crewboss member say <name> "<text>"',
    `- crewboss team say <team> "<text>" --author "${leadName}"  (hand work or a question to another team's lead)`,
    `- crewboss watch add --team ${team.id} --name "Signal" --every 15 "read-only command" [--metric]`,
    `- crewboss watch list --team ${team.id} | crewboss watch show|pause|resume|rm <id>`,
    'Create watches yourself for signals that matter to the user’s goals: sales, signups, traffic, errors, new comments, deadlines. Use read-only commands that print a short stable summary; omit timestamps that change on every run. Remove noisy watches. Mark at most one of them `--metric` as your team\'s headline number.',
    'On every round, check dates and deadlines in your tasks’ goals, memory and conversation. If anything is due within about 48 hours, act now or ask for approval now instead of waiting.',
    '- crewboss agent <persona> "<task>" | crewboss agent --member <name> "<task>"',
    '- crewboss task list|show|add|update|done|comment ...',
    '- crewboss member proposals <name> | crewboss proposal approve|reject <id>',
    `- crewboss memory add "<text>" --scope team:${team.id} | crewboss memory list|search|rm ...`,
    '- crewboss memory list --scope global | crewboss memory add "<shared fact>" --scope global  (shared company wiki)',
    'Record user preferences in memory starting with PREFERENCE:.',
    "Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for the user's answer. Record granted permission in memory starting with APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.",
    `Set next_check_in_minutes for your next useful check (15 minutes to 7 days); if you omit it or use null, your next team round is in ${heartbeat} minutes.`,
    'In read mode, only investigate and propose actions; do not make changes.',
    'End your answer with ONE fenced ```json block containing:',
    '{"summary":"...","actions":["..."],"digest":"rolling conversation summary","messages":["reply to the user"],"question":"optional question","memory":["PREFERENCE: ..."],"next_check_in_minutes":null,"status":"active","role_proposal":{"text":"optional: proposed new text for your own role file"}}',
    "Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. When the conversation has something new, update digest (at most 1200 characters) with decisions, approvals, the user's open requests and pending questions; it replaces the previous digest and is how you remember older messages.",
    `next_check_in_minutes is optional for the team conversation (omit or null for a ${heartbeat}-minute heartbeat; otherwise 15 minutes to 7 days). actions, digest, memory, question, findings, and role_proposal are optional.`,
  ].join('\n'));
  parts.push(`# Watches\n\n${team.watches?.length ? team.watches.map((w) => `- ${w.name} (${w.id})${w.metric ? ' [metric]' : ''}: every ${w.every_minutes} min, last change ${w.last_change_at ?? 'never'}, last error ${w.last_error ?? 'none'} [${w.status}]`).join('\n') : 'None.'}`);
  return parts.join('\n\n');
}

function formatTeamMembers(members, now = new Date()) {
  if (!members.length) return '# Team members\n\nNone.';
  const lines = ['# Team members', ''];
  for (const m of members) {
    const tags = [
      ...(m.lead ? ['lead'] : []),
      `role: ${m.role ?? 'none'}`,
      m.paused_at ? 'paused' : 'active',
    ];
    const tasks = m.open_tasks?.length
      ? `${m.open_tasks.length} (${m.open_tasks.map((t) => `#${t.id} "${t.title}"`).join(', ')})`
      : 'none';
    const last = m.last_run
      ? `${m.last_run.started_at} [${m.last_run.status}] ${m.last_run.summary || '(no summary)'}`
      : 'no runs yet';
    lines.push(`- ${m.name} [${tags.join(', ')}] open tasks: ${tasks}; last run: ${last}`);
    if (m.review_runs?.length) lines.push(`  - since last review: ${m.review_runs.map((run) => `${run.started_at} [${run.status}] ${clipChars(run.summary || '(no summary)', 200)}`).join('; ')}`);
    for (const task of m.open_tasks ?? []) {
      if (task.status === 'paused' || (task.due && task.due < localDateString(now))) {
        lines.push(`  - ${task.status === 'paused' ? 'blocked/paused' : 'overdue'}: #${task.id} "${task.title}"${task.due ? ` (due ${task.due})` : ''}`);
      }
    }
  }
  lines.push('', 'Hand work to a member by assigning a task (`crewboss task add "<title>" --project <project> --member <name>`) or messaging them (`crewboss member say <name> "<text>"`).');
  return lines.join('\n');
}

function formatLeadOpenTasks(members) {
  const tasks = (members.find((member) => member.lead)?.open_tasks ?? [])
    .filter((task) => task.status === 'open' || task.status === 'in_progress');
  if (!tasks.length) return "# Lead's open tasks\n\nNone.";
  return `# Lead's open tasks\n\n${tasks.map((task) =>
    `- #${task.id} [${task.status}, priority: ${task.priority}, due: ${task.due ?? 'none'}] ${task.title}${task.project ? ` (project: ${task.project})` : ''}`
  ).join('\n')}`;
}

function formatTeamTasks(tasks) {
  if (!tasks.length) return '# Recurring tasks\n\nNone.';
  const lines = ['# Recurring tasks', ''];
  for (const r of tasks) {
    const state = r.awaiting_reply ? 'waiting for reply' : r.status;
    const cadence = r.schedule ? `schedule: ${r.schedule}` : r.every_minutes ? `every ${r.every_minutes}m` : 'adaptive';
    const next = r.next_check_at ?? 'none';
    const last = r.last_run ? `${r.last_run.started_at} [${r.last_run.status}] ${r.last_run.summary || '(no summary)'}` : 'no runs yet';
    lines.push(`- ${r.id} "${r.title}" [${state}, ${cadence}, mode: ${r.mode}] next_check: ${next}; last run: ${last}`);
    if (r.recent_runs?.length > 1) {
      for (const run of r.recent_runs.slice(1)) {
        lines.push(`  - earlier run ${run.started_at} [${run.status}]: ${run.summary || '(no summary)'}`);
      }
    }
    if (r.waiting_question) lines.push(`  - waiting question: ${r.waiting_question.text}`);
  }
  return lines.join('\n');
}

function memberFrame(member, team = null, lead = null, policy = {}, teammates = [], pendingQuestions = []) {
  const parts = [`# Member: ${member.name}`];
  const pending = pendingQuestionsSection(pendingQuestions);
  if (pending) parts.push(pending);
  if (team && member.lead) {
    parts.push(`You are ${member.name}, lead of team ${team.name}. Read your inbox and assigned open tasks, take action, and report back.`);
  } else if (team) {
    parts.push(`You are ${member.name}, a member of team ${team.name}${lead ? ` (lead: ${lead.name})` : ''}. Read your inbox and assigned open tasks, take action, and report back.`);
  } else {
    parts.push(`You are ${member.name}. Read your inbox and assigned open tasks, take action, and report back.`);
  }
  if (team?.goal?.trim()) {
    parts.push(`Your team's goal: ${team.goal.trim()}`);
  }
  if (team?.rules?.trim()) {
    parts.push(`# Rules\n\n${team.rules.trim()}\n\nAlways follow these rules above any general guidance below.`);
  }
  if (team && member.lead && policy.coordinatorTeam === team.name) {
    parts.push('You are the only voice to the user for proactive team updates. Merge other teams’ results; group questions needing the user in one message naming each team. When relaying a question, include the decision, concrete options, and recommendation so it stands on its own. Answer team questions yourself when you can.');
  }
  if (team && member.lead && policy.opsTeam === team.name) {
    parts.push(`Review internal retry errors and escalate only important failures${policy.coordinatorTeam ? ` through the lead of ${policy.coordinatorTeam}` : ''}.`);
  }
  const deliveryNote = team && !member.lead
    ? `Your messages go to your team lead (${lead?.name ?? team.name}) as updates, not directly to the user. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings. Use question when you need an answer.`
    : team && member.lead
      ? `Your proactive messages go ${policy.coordinatorTeam && policy.coordinatorTeam !== team.name ? `to the lead of ${policy.coordinatorTeam}` : `to the user in team ${team.name}'s conversation thread`}. Keep them concise and plain text.`
      : 'Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings.';
  const teammateNames = teammates.filter((m) => m.id !== member.id).map((m) => m.name);
  const commandLines = [
    'You can manage your assigned tasks and memory with the crewboss CLI available on PATH (CREWBOSS_CONFIG is already set):',
    '- crewboss task list|show|add|update|done|comment ...',
    ...(team && teammateNames.length
      ? [`- crewboss task add "<title>" --project <project> --member <teammate>  (hand off work to a teammate: ${teammateNames.join(', ')})`]
      : []),
    ...(team ? ['- crewboss team say <team> "<text>"  (message another team\'s lead directly)'] : []),
    `- crewboss memory add "<text>" --scope member:${member.id} | crewboss memory list|search|rm ...`,
    '- crewboss memory add "<text>" --scope global  (the shared company wiki: read it for durable, cross-team facts, and add to it)',
  ];
  parts.push([
    messageStyle(policy),
    deliveryNote,
    'Work on ONE task per shift: the task shown under # Current task (marked in_progress at shift start). Do not try to finish your whole queue in one shift. Before ending your shift, close it (`crewboss task done <id>` or `"status":"done"` in your JSON report) or leave a progress note or question on it (`crewboss task comment <id> "..."`). Review # Open tasks for your full queue and tell your lead if you are overloaded.',
    ...commandLines,
    'In read mode, only investigate and propose actions; do not make changes.',
    "Before an action that leaves the user's own systems or cannot be undone and has not been approved (sending anything to third parties or posting on external platforms, spending money, deleting data), use question and wait for an answer. Record granted permission in memory starting with APPROVED:, or a refusal with DENIED:, so you do not ask twice. Never treat silence as approval.",
    'End your answer with ONE fenced ```json block containing:',
    '{"summary":"...","status":"active|done","actions":["..."],"messages":["optional message"],"question":"optional question","memory":["durable lesson or preference"],"findings":[{"severity":"high|medium|low","title":"...","evidence":"...","proposal":"..."}],"role_proposal":{"text":"optional: proposed new text for your own role file"}}',
    'Keep summary to at most 600 characters: what changed and why it matters. Put details in actions. Use status "done" only when your current task is complete; otherwise omit status or use "active". actions, messages, question, memory, findings, and role_proposal are optional.',
  ].join('\n'));
  return parts.join('\n\n');
}

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const TASK_ID_TOKEN_RE = /\b[a-f0-9]{8}\b/gi;
const ASSIGNED_PREFIX = 'New task assigned:';

function compareTimestamps(a, b) {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  return String(a).localeCompare(String(b));
}

/** Order open one-off tasks: earliest due date/time first, then highest priority, then oldest. */
export function compareMemberTasks(a, b) {
  const aHasDue = Boolean(a.due);
  const bHasDue = Boolean(b.due);
  if (aHasDue !== bHasDue) return aHasDue ? -1 : 1;
  if (aHasDue && bHasDue) {
    const dueCmp = compareTimestamps(a.due, b.due);
    if (dueCmp !== 0) return dueCmp;
  }
  const prioCmp = (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3);
  if (prioCmp !== 0) return prioCmp;
  if (a.created_at && b.created_at) {
    const createdCmp = compareTimestamps(a.created_at, b.created_at);
    if (createdCmp !== 0) return createdCmp;
  }
  return 0;
}

/**
 * Pick ONE open one-off task for a member shift:
 * 1. The open task pointed to by unread inbox messages (explicit messages before automatic
 *    assignment notices; newest explicit message wins, or highest-ranked among tied tasks).
 * 2. Else the open task with earliest due date/time, then highest priority, then oldest.
 */
export function selectMemberTask(openTasks, unreadMessages = []) {
  if (!openTasks?.length) return null;
  const byId = new Map(openTasks.map((t) => [t.id.toLowerCase(), t]));
  const referencedIn = (msg) => {
    const matches = String(msg?.text ?? '').match(TASK_ID_TOKEN_RE) ?? [];
    const seen = new Set();
    const found = [];
    for (const token of matches) {
      const task = byId.get(token.toLowerCase());
      if (task && !seen.has(task.id)) {
        seen.add(task.id);
        found.push(task);
      }
    }
    return found;
  };

  const explicit = unreadMessages.filter((m) => !String(m?.text ?? '').startsWith(ASSIGNED_PREFIX));
  for (let i = explicit.length - 1; i >= 0; i -= 1) {
    const refs = referencedIn(explicit[i]);
    if (refs.length) return [...refs].sort(compareMemberTasks)[0];
  }

  const assignedRefs = new Map();
  for (const msg of unreadMessages) {
    if (!String(msg?.text ?? '').startsWith(ASSIGNED_PREFIX)) continue;
    for (const task of referencedIn(msg)) assignedRefs.set(task.id, task);
  }
  if (assignedRefs.size) return [...assignedRefs.values()].sort(compareMemberTasks)[0];

  return [...openTasks].sort(compareMemberTasks)[0];
}

function formatMemberCurrentTask(task, comments = []) {
  if (!task) return '';
  const lines = [
    '# Current task',
    '',
    'Focus on this ONE task during this shift (marked in_progress):',
    `- ID: #${task.id}`,
    `- Title: ${task.title}`,
    `- Status: ${task.status}`,
    `- Priority: ${task.priority}`,
    `- Due: ${task.due ?? 'none'}`,
  ];
  if (task.project) lines.push(`- Project: ${task.project}`);
  if (task.notes?.trim()) lines.push(`- Notes: ${clipChars(task.notes.replace(/\s+/g, ' ').trim(), 500)}`);
  if (comments.length) {
    lines.push('- Recent comments:');
    for (const c of comments) {
      const who = c.author ? `${c.author}: ` : '';
      lines.push(`  - ${c.created_at} ${who}${clipChars(String(c.body ?? '').replace(/\s+/g, ' ').trim(), 300)}`);
    }
  }
  lines.push(
    '',
    `When finished, close #${task.id} (\`crewboss task done ${task.id}\` or \`"status":"done"\` in your JSON report). Otherwise leave a progress note or question (\`crewboss task comment ${task.id} "..."\`); if you do not close or comment directly, your shift summary/question will be recorded as a comment on #${task.id}.`,
  );
  return lines.join('\n');
}

function formatMemberOpenTasks(tasks, currentTaskId = null, { hasLead = false } = {}) {
  if (!tasks.length) return '# Open tasks\n\nNone.';
  const lines = [`# Open tasks (queue: ${tasks.length})`, ''];
  for (const t of tasks) {
    const meta = [t.status, `priority: ${t.priority}`, `due: ${t.due ?? 'none'}`, t.project ? `project: ${t.project}` : null]
      .filter(Boolean).join(', ');
    const marker = currentTaskId && t.id === currentTaskId ? ' [current]' : '';
    const notes = t.notes?.trim() ? `: ${clipChars(t.notes.replace(/\s+/g, ' ').trim(), 200)}` : '';
    lines.push(`- #${t.id} [${meta}] ${t.title}${marker}${notes}`);
  }
  if (hasLead) {
    lines.push('', 'This is your full open queue. Work only on your current task this shift; if the queue is overloaded or priorities conflict, tell your lead.');
  }
  return lines.join('\n');
}

export function buildTeamPrompt(config, team, { lead = null, persona = null, mode = 'write', members = [], otherTeams = [],
  tasks = [], brief = false, memory = '', messages = [], unread = [], updates = [], memberUpdates = [], proposals = [],
  wakeReasons = [], heldMessages = [], pendingQuestions = null, now = new Date() } = {}) {
  const parts = [];
  const unresolvedQuestions = pendingQuestions ?? unansweredUserQuestions(messages);
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  const skills = skillsSection(persona);
  if (skills) parts.push(skills);
  parts.push(teamFrame(team, lead, config.policy, unresolvedQuestions));
  parts.push(formatTeamMembers(members, now));
  if (lead) parts.push(formatLeadOpenTasks(members));
  if (proposals.length) parts.push(`# Pending role proposals\n\n${proposals.map((p) => `- #${p.id} ${p.member_name}: ${clipChars(p.text, 500)}; approve with \`crewboss proposal approve ${p.id}\` or reject with \`crewboss proposal reject ${p.id}\``).join('\n')}`);
  const agents = agentsSection(config);
  if (agents) parts.push(agents);
  const peers = otherTeams.filter((other) => other.id !== team.id).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 12);
  if (peers.length) {
    const directory = peers.map((other) => `- ${other.name}${other.paused_at ? ' [paused]' : ''}: ${other.status || 'no recent activity'}`.replace(/\s+/g, ' ').slice(0, 160)).join('\n');
    parts.push(`# Other teams\n\n${directory}\n\nTheir conversations are separate and are not in your context. Look at one only when the user's request needs it, with \`crewboss team show <name>\` or \`crewboss team messages <name> --limit 20\`. To hand work or a question to another team, run \`crewboss team say <name> "<text>" --author "<your name>"\`. Never copy another team's conversation into yours.`);
  }
  if (!brief && unread.length === 0 && wakeReasons.length === 0) {
    parts.push("# Heartbeat round\n\nReview your team's recurring tasks and goals. Pick something useful to move forward: create or adjust a task, launch an agent, or propose an idea. Tell the user in one short message what you are doing. Stay silent only if there is truly nothing useful.");
  }
  if (brief) {
    const briefText = config.policy?.briefText ?? defaultBriefText(config.policy?.messageMaxChars ?? 200);
    parts.push(`# Daily brief\n\nIt is time for your daily brief${team.last_brief_on ? ` (last brief: ${team.last_brief_on})` : ''}. ${briefText}`);
    if (heldMessages.length) parts.push(`# Held proactive updates for this brief\n\n${heldMessages.map((m) => `- ${m.text}`).join('\n')}`);
  }
  parts.push(formatTeamTasks(tasks));
  if (updates.length) parts.push(`# Unread task updates (newest last)\n\n${updates.map((m) => `- ${m.at} ${m.task_title}: ${m.text}`).join('\n')}`);
  if (memberUpdates.length) parts.push(`# Unread member updates (newest last)\n\n${memberUpdates.map((m) => `- ${m.at} ${m.author ?? 'Member'}: ${m.text}`).join('\n')}`);
  if (memory.trim()) parts.push(memory.trim());
  if (team.digest || messages.length || unread.length) {
    const digest = clipUtf8(team.digest ?? '', 1200);
    const { recent, fresh } = conversationLines(messages, unread, lead?.name ?? team.name, digest);
    parts.push(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n${recent || 'None'}\n\nUnread user messages (newest last):\n${fresh || 'None'}`);
  }
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

export function buildMemberPrompt(config, member, { persona = null, team = null, lead = null, mode = 'write',
  memory = '', runs = [], openTasks = [], currentTask = undefined, currentTaskComments = [],
  messages = [], unread = [], wakeReasons = [], teammates = [], pendingQuestions = null, now = new Date() } = {}) {
  const parts = [];
  const unresolvedQuestions = pendingQuestions ?? unansweredUserQuestions(messages);
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  const skills = skillsSection(persona);
  if (skills) parts.push(skills);
  parts.push(memberFrame(member, team, lead, config.policy, teammates, unresolvedQuestions));
  if (memory.trim()) parts.push(memory.trim());
  if (runs.length) {
    const [latest, ...older] = runs.slice(0, 5);
    const lines = [`- ${latest.started_at} [${latest.status}]: ${clipChars(latest.summary, 1500)}`];
    const actions = formatRunActions(latest.actions);
    if (actions) lines[0] += `; actions: ${clipChars(actions, 800)}`;
    for (const run of older) lines.push(`- ${run.started_at} [${run.status}]: ${clipChars(run.summary, 200)}`);
    parts.push(`# Previous runs\n\n${lines.join('\n')}`);
  }
  if (messages.length || unread.length) {
    const { recent, fresh } = conversationLines(messages, unread, member.name, '');
    parts.push(`# Inbox\n\nRecent messages:\n${recent || 'None'}\n\nUnread messages (newest last):\n${fresh || 'None'}`);
  }
  const orderedTasks = [...openTasks].sort(compareMemberTasks);
  const focus = currentTask === undefined ? selectMemberTask(orderedTasks, unread) : currentTask;
  if (focus) parts.push(formatMemberCurrentTask(focus, currentTaskComments));
  parts.push(formatMemberOpenTasks(orderedTasks, focus?.id ?? null, { hasLead: Boolean(team && !member.lead) }));
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (mode === 'write' && config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
  parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  return `${parts.join('\n\n')}\n`;
}

/** Resolve a recurring task's prompt file against its mod folder (for mod tasks) or workspace root. */
export function resolveTaskPromptPath(config, task) {
  if (!task.prompt_file) return null;
  if (path.isAbsolute(task.prompt_file)) return task.prompt_file;
  if (task.source?.startsWith('mod:')) {
    const modName = task.source.slice(4);
    const modDir = config.mods?.[modName]?.dir;
    if (modDir) return path.resolve(modDir, task.prompt_file);
  }
  return path.resolve(config.root, task.prompt_file);
}

/**
 * Prompt for a recurring task (covers both prompt-file tasks with optional collect data
 * and goal-driven ongoing recurring tasks).
 */
export function buildTaskPrompt(config, task, {
  persona = null, member = null, team = null, lead = null, mode = task.mode,
  memory = '', communication = '', runs = [], openTasks = [],
  messages = [], unread = [], wakeReasons = [], roundKind = null,
  collected = '', collectPath = null, now = new Date(),
} = {}) {
  const adaptive = !task.schedule && !task.every_minutes;
  let attachment = null;
  const parts = [];
  if (config.preamble?.trim()) parts.push(config.preamble.trim());
  if (persona?.body) parts.push(persona.body);
  const skills = skillsSection(persona);
  if (skills) parts.push(skills);

  if (task.prompt_file) {
    parts.push(fs.readFileSync(resolveTaskPromptPath(config, task), 'utf8').trimEnd());
    parts.push(messageStyle(config.policy));
    if (task.goal?.trim()) parts.push(`# Goal\n\n${task.goal.trim()}`);
  } else {
    const isNonLead = Boolean(team && member && !member.lead);
    const isLead = Boolean(team && member?.lead);
    const deliveryNote = isNonLead
      ? `Your messages go to your team lead (${lead?.name ?? team.name}) as updates, not directly to the user. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings. Use question when you need an answer.`
      : isLead
        ? `Your proactive messages go ${config.policy?.coordinatorTeam && config.policy.coordinatorTeam !== team.name ? `to the lead of ${config.policy.coordinatorTeam}` : `to the user in team ${team.name}'s conversation thread`}. Put one short note in messages saying what changed and why it matters. Keep the detailed account in summary, actions, and findings.`
        : '';
    const top = isNonLead
      ? `# Recurring task\n\nYou are ${member.name} on team ${team.name}. You own this task over time. Check what your previous actions achieved. Pick the 1–3 highest-impact next actions and do them now. In read mode, only investigate and propose actions; do not make changes. After a run with meaningful work or a new finding, write a short note for your team lead in messages. Stay silent only when nothing happened.`
      : FRAME_TOP;
    const frameParts = [top, messageStyle(config.policy)];
    if (deliveryNote) frameParts.push(deliveryNote);
    if (isLead && config.policy?.coordinatorTeam === team.name) {
      frameParts.push('You are the only voice to the user for proactive team updates. Merge other teams’ results; group questions needing the user in one message naming each team. When relaying a question, include the decision, concrete options, and recommendation so it stands on its own. Answer team questions yourself when you can.');
    }
    if (team?.rules?.trim()) {
      frameParts.push(`# Rules\n\n${team.rules.trim()}\n\nFollow the rules above before applying the general approval guidance below.`);
    }
    frameParts.push(taskApprovalFrame({ adaptive, allowDone: task.source === 'store',
      defaultNextCheckMinutes: config.policy?.defaultNextCheckMinutes ?? 1440 }));
    parts.push(frameParts.join('\n\n'));
    if (task.goal?.trim()) parts.push(`# Goal\n\n${task.goal.trim()}`);
    if (team && !persona && !task.persona && !member?.role) {
      const agents = agentsSection(config);
      if (agents) parts.push(agents);
    }
  }

  if (openTasks.length) parts.push(formatOpenTasks(openTasks).trim());
  if (memory.trim()) parts.push(memory.trim());
  if (communication.trim()) parts.push(communication.trim());
  if (runs.length) {
    const [latest, ...older] = runs.slice(0, 5);
    const lines = [`- ${latest.started_at} [${latest.status}]: ${clipChars(latest.summary, 1500)}`];
    const actions = formatRunActions(latest.actions);
    if (actions) lines[0] += `; actions: ${clipChars(actions, 800)}`;
    for (const run of older) lines.push(`- ${run.started_at} [${run.status}]: ${clipChars(run.summary, 200)}`);
    parts.push(`# Previous runs\n\n${lines.join('\n')}\nDetails: crewboss task show ${task.id}`);
  }
  if (task.digest || messages.length || unread.length) {
    const digest = clipUtf8(task.digest ?? '', 1200);
    const { recent, fresh } = conversationLines(messages, unread, member?.name ?? 'Task', digest);
    parts.push(`# Conversation\n\n${digest ? `Summary so far: ${digest}\n\n` : ''}Recent messages:\n${recent || 'None'}\n\nUnread user messages (newest last):\n${fresh || 'None'}`);
  }
  if (collected) {
    if (Buffer.byteLength(collected, 'utf8') < INLINE_COLLECT_BYTES) {
      parts.push(`# Collected data\n\n${collected}`);
    } else {
      attachment = collectPath;
      parts.push(`# Collected data\nRead the attached context file: ${collectPath}`);
    }
  }
  if (wakeReasons.length) parts.push(formatWakeReasons(wakeReasons));
  if (roundKind) parts.push(roundKindSection(config.preamble, roundKind, config.policy));
  if (mode === 'write') {
    if (config.writeInstructions?.trim()) parts.push(config.writeInstructions.trim());
    if (task.prompt_file) parts.push('Return the Markdown report and fenced JSON block specified above, documenting what you changed.');
  } else if (task.prompt_file) {
    parts.push('Return the Markdown report and fenced JSON block specified above. Do not edit files or run writing commands.');
  }
  if (!task.prompt_file) {
    parts.push(`Current local time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
  }
  return { prompt: `${parts.join('\n\n')}\n`, attachment };
}
