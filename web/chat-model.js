/**
 * Pure, DOM-free conversation model: composer parser, thread list ordering,
 * 24h session thread window, unread markers, activity filtering, viewer name
 * settings, and team header model.
 */

export const SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_VIEWER_NAME = 'User';

const READ_PREFIX = 'crewboss:chat:read:';
const ACTIVITY_PREFIX = 'crewboss:chat:activity:';
const VIEWER_KEY = 'crewboss:chat:viewer_name';
const INTERNAL_NOTIFY_RE = /^(run|task|team|member):/;

export function teamThreadId(teamId) {
  return `team:${teamId}`;
}

export function sessionThreadId(notify) {
  return `session:${notify}`;
}

export function parseThreadId(threadId) {
  if (typeof threadId !== 'string' || !threadId) return null;
  if (threadId.startsWith('team:')) {
    const teamId = threadId.slice(5);
    return teamId ? { kind: 'team', teamId } : null;
  }
  if (threadId.startsWith('session:')) {
    const session = threadId.slice(8);
    return session ? { kind: 'session', session } : null;
  }
  return null;
}

export function isInteractiveSessionNotify(notify) {
  if (typeof notify !== 'string') return false;
  const trimmed = notify.trim();
  return Boolean(trimmed) && !INTERNAL_NOTIFY_RE.test(trimmed);
}

export function formatSessionTitle(notify) {
  let segment = String(notify ?? '').replace(/^uds:/, '');
  segment = segment.split(/[\\/]/).filter(Boolean).at(-1) ?? segment;
  segment = segment.replace(/\.[^.]*$/, '').replace(/^claude-/, '');
  return `Session ${segment || 'interactive'}`.slice(0, 28);
}

export function sanitizeViewerName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || DEFAULT_VIEWER_NAME;
}

export function getViewerName(storage) {
  try {
    const stored = storage?.getItem?.(VIEWER_KEY);
    return stored ? sanitizeViewerName(stored) : DEFAULT_VIEWER_NAME;
  } catch {
    return DEFAULT_VIEWER_NAME;
  }
}

export function setViewerName(storage, raw) {
  const value = sanitizeViewerName(raw);
  try {
    storage?.setItem?.(VIEWER_KEY, value);
  } catch {
    /* Storage may be unavailable. */
  }
  return value;
}

// ---- Unread & activity storage helpers -------------------------------------------------

export function getReadCursor(storage, threadId) {
  if (!threadId) return 0;
  try {
    const raw = storage?.getItem?.(`${READ_PREFIX}${threadId}`);
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

export function setReadCursor(storage, threadId, messageId) {
  if (!threadId) return 0;
  const current = getReadCursor(storage, threadId);
  const candidate = Number(messageId);
  const next = Number.isSafeInteger(candidate) && candidate > current ? candidate : current;
  if (next > current) {
    try {
      storage?.setItem?.(`${READ_PREFIX}${threadId}`, String(next));
    } catch {
      /* Storage may be unavailable. */
    }
  }
  return next;
}

export function isThreadUnread(thread, readCursor = 0) {
  if (!thread) return false;
  const latest = Number(thread.lastMessageId) || 0;
  return latest > (Number(readCursor) || 0);
}

export function markThreadRead(storage, threadId, latestMessageId) {
  return setReadCursor(storage, threadId, latestMessageId);
}

export function markAllThreadsRead(storage, threads = []) {
  const updated = {};
  for (const thread of threads) {
    if (!thread?.id) continue;
    updated[thread.id] = setReadCursor(storage, thread.id, thread.lastMessageId || 0);
  }
  return updated;
}

export function getActivityPref(storage, threadId) {
  if (!threadId) return false;
  try {
    return storage?.getItem?.(`${ACTIVITY_PREFIX}${threadId}`) === 'true';
  } catch {
    return false;
  }
}

export function setActivityPref(storage, threadId, enabled) {
  const value = Boolean(enabled);
  if (!threadId) return value;
  try {
    storage?.setItem?.(`${ACTIVITY_PREFIX}${threadId}`, value ? 'true' : 'false');
  } catch {
    /* Storage may be unavailable. */
  }
  return value;
}

// ---- Thread list ordering & 24h session window -----------------------------------------

function parseTimeMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function ownerTeamForRun(run, memberTeamById, taskTeamById) {
  if (!run) return null;
  if (run.team_id) return String(run.team_id);
  if (run.member_id && memberTeamById.has(String(run.member_id))) {
    return memberTeamById.get(String(run.member_id));
  }
  if (run.task_id && taskTeamById.has(String(run.task_id))) {
    return taskTeamById.get(String(run.task_id));
  }
  if (typeof run.notify === 'string') {
    if (run.notify.startsWith('team:')) return run.notify.slice(5);
    if (run.notify.startsWith('member:')) {
      const mId = run.notify.slice(7);
      if (memberTeamById.has(mId)) return memberTeamById.get(mId);
    }
    if (run.notify.startsWith('task:')) {
      const tId = run.notify.slice(5);
      if (taskTeamById.has(tId)) return taskTeamById.get(tId);
    }
  }
  return null;
}

function sessionSubtitle(events) {
  const started = [...events].reverse().find((ev) => ev.kind === 'started');
  const raw = String(started?.message ?? started?.text ?? '');
  const sep = raw.indexOf(': ');
  const task = (sep >= 0 ? raw.slice(sep + 2) : raw).replace(/\s+/g, ' ').trim();
  return task ? task.slice(0, 80) : 'Interactive session';
}

/**
 * Build the ordered thread list:
 * 1. Teams first: coordinator team (if configured) at the very top, then remaining
 *    teams sorted by latest activity descending.
 * 2. Recent interactive session threads: runs with an interactive `notify` address
 *    that had at least one event within the last 24 hours, sorted by latest event descending.
 */
export function buildThreadList({
  teams = [],
  events = [],
  runningRuns = [],
  members = [],
  tasks = [],
  coordinatorTeam = null,
  nowMs = Date.now(),
} = {}) {
  const memberTeamById = new Map();
  for (const m of members) {
    if (m?.id && m.team_id) memberTeamById.set(String(m.id), String(m.team_id));
  }
  const taskTeamById = new Map();
  for (const t of tasks) {
    if (t?.id && t.team_id) taskTeamById.set(String(t.id), String(t.team_id));
  }

  const workingByTeam = new Map();
  const workingBySession = new Map();
  for (const run of runningRuns) {
    if (run?.status && run.status !== 'running') continue;
    const tId = ownerTeamForRun(run, memberTeamById, taskTeamById);
    if (tId) {
      workingByTeam.set(tId, (workingByTeam.get(tId) || 0) + 1);
    } else if (isInteractiveSessionNotify(run?.notify)) {
      const key = run.notify.trim();
      workingBySession.set(key, (workingBySession.get(key) || 0) + 1);
    }
  }

  const coordNeedle = coordinatorTeam ? String(coordinatorTeam).trim().toLowerCase() : null;

  const teamThreads = teams.map((team) => {
    const id = teamThreadId(team.id);
    const isCoordinator = Boolean(coordNeedle && (
      String(team.name ?? '').toLowerCase() === coordNeedle
      || String(team.id ?? '').toLowerCase() === coordNeedle
    ));
    const lastActivityMs = Math.max(
      parseTimeMs(team.last_message_at),
      parseTimeMs(team.status_at),
      parseTimeMs(team.updated_at),
      parseTimeMs(team.created_at),
    );
    const lastActivityAt = lastActivityMs ? new Date(lastActivityMs).toISOString() : null;
    return {
      id,
      kind: 'team',
      teamId: team.id,
      title: team.name,
      subtitle: team.status || team.goal || '',
      isCoordinator,
      paused: Boolean(team.paused_at),
      pausedAt: team.paused_at ?? null,
      lastMessageId: Number(team.last_message_id) || 0,
      lastActivityMs,
      lastActivityAt,
      workingCount: workingByTeam.get(String(team.id)) || 0,
    };
  });

  teamThreads.sort((a, b) => (
    Number(b.isCoordinator) - Number(a.isCoordinator)
    || b.lastActivityMs - a.lastActivityMs
    || a.title.localeCompare(b.title)
  ));

  // Group events for interactive sessions and enforce the 24h activity window.
  const sessionEvents = new Map();
  for (const ev of events) {
    if (!isInteractiveSessionNotify(ev?.notify)) continue;
    const key = ev.notify.trim();
    if (!sessionEvents.has(key)) sessionEvents.set(key, []);
    sessionEvents.get(key).push(ev);
  }

  const cutoffMs = nowMs - SESSION_WINDOW_MS;
  const sessionThreads = [];
  for (const [notify, evList] of sessionEvents) {
    evList.sort((a, b) => parseTimeMs(a.at) - parseTimeMs(b.at) || (Number(a.id) || 0) - (Number(b.id) || 0));
    const latest = evList.at(-1);
    const latestMs = parseTimeMs(latest?.at);
    if (!latestMs || latestMs < cutoffMs) continue;
    const runIds = [...new Set(evList.map((e) => Number(e.run_id)).filter(Number.isSafeInteger))];
    sessionThreads.push({
      id: sessionThreadId(notify),
      kind: 'session',
      session: notify,
      teamId: null,
      title: formatSessionTitle(notify),
      subtitle: sessionSubtitle(evList),
      isCoordinator: false,
      paused: false,
      pausedAt: null,
      lastMessageId: Math.max(0, ...evList.map((e) => Number(e.id) || 0)),
      lastActivityMs: latestMs,
      lastActivityAt: latest.at,
      workingCount: workingBySession.get(notify) || 0,
      runIds,
    });
  }

  sessionThreads.sort((a, b) => (
    b.lastActivityMs - a.lastActivityMs
    || a.title.localeCompare(b.title)
  ));

  return [...teamThreads, ...sessionThreads];
}

// ---- Message normalization & activity filter -------------------------------------------

export function isConversationItem(item) {
  if (!item) return false;
  return item.category === 'human' || item.category === 'team' || item.category === 'member';
}

export function filterThreadItems(items = [], { showActivity = false, threadKind = 'team' } = {}) {
  if (threadKind === 'session') {
    return showActivity
      ? [...items]
      : items.filter((item) => item.category !== 'system');
  }
  return showActivity ? [...items] : items.filter(isConversationItem);
}

export function countUnreadConversation(items = [], readCursor = 0) {
  const after = Number(readCursor) || 0;
  return items.filter((item) => isConversationItem(item) && (Number(item.numericId) || 0) > after).length;
}

export function normalizeTeamMessage(msg, { teamName = 'Team', teamId = null } = {}) {
  const isIncoming = msg.direction === 'in';
  const isUser = isIncoming && msg.origin !== 'system';
  const category = isIncoming ? (isUser ? 'human' : 'system') : 'team';
  const author = isIncoming
    ? (msg.author || DEFAULT_VIEWER_NAME)
    : (msg.author || teamName);
  return {
    key: `msg:${msg.id}`,
    numericId: Number(msg.id) || 0,
    category,
    direction: msg.direction ?? 'out',
    kind: msg.kind ?? 'message',
    author,
    text: String(msg.text ?? ''),
    at: msg.at ?? '',
    runId: null,
    memberId: null,
    memberName: null,
    teamId: teamId ?? msg.owner_id ?? null,
    origin: msg.origin ?? null,
    status: null,
    canReply: category !== 'system',
    hasYesNo: category === 'team' && msg.direction === 'out' && msg.kind === 'question',
  };
}

export function normalizeMemberMessage(msg, { memberName = 'Member', memberId = null, teamId = null } = {}) {
  const isIncoming = msg.direction === 'in';
  const category = isIncoming ? 'human' : 'member';
  const author = isIncoming
    ? (msg.author || DEFAULT_VIEWER_NAME)
    : (msg.author || memberName);
  return {
    key: `msg:${msg.id}`,
    numericId: Number(msg.id) || 0,
    category,
    direction: msg.direction ?? 'out',
    kind: msg.kind ?? 'message',
    author: isIncoming ? `${author} → @${memberName}` : author,
    text: String(msg.text ?? ''),
    at: msg.at ?? '',
    runId: null,
    memberId: memberId ?? msg.owner_id ?? null,
    memberName,
    teamId,
    origin: msg.origin ?? null,
    status: null,
    canReply: true,
    hasYesNo: false,
  };
}

export function normalizeRunEvent(ev) {
  const runId = Number(ev.run_id ?? ev.owner_id);
  const isReply = ev.direction === 'in' || ev.kind === 'reply';
  const persona = ev.run_name || 'agent';
  return {
    key: `msg:${ev.id}`,
    numericId: Number(ev.id) || 0,
    category: isReply ? 'human' : 'agent',
    direction: ev.direction ?? 'out',
    kind: ev.kind ?? 'note',
    author: isReply ? (ev.author || DEFAULT_VIEWER_NAME) : `${persona} #${runId}`,
    text: String(ev.message ?? ev.text ?? ''),
    at: ev.at ?? '',
    runId: Number.isSafeInteger(runId) ? runId : null,
    memberId: null,
    memberName: null,
    teamId: ev.team?.id ?? null,
    origin: ev.origin ?? null,
    status: null,
    canReply: !isReply && Number.isSafeInteger(runId),
    hasYesNo: false,
  };
}

export function normalizeRoundItem(run) {
  const id = Number(run.id);
  const label = run.kind === 'team'
    ? `${run.team?.name || run.name || 'Team'} round`
    : run.kind === 'member'
      ? `${run.member?.name || run.name || 'Member'} shift`
      : run.kind === 'task'
        ? (run.task?.title || run.name || 'Task')
        : `${run.name || 'agent'} #${id}`;
  const summary = String(run.summary || '').replace(/\s+/g, ' ').trim();
  const status = run.status || (run.phase === 'started' ? 'running' : 'ok');
  const text = summary ? `${status} · ${summary}` : status;
  return {
    key: `round:${id}`,
    numericId: 0,
    category: 'round',
    direction: 'out',
    kind: 'round',
    author: label,
    text,
    at: run.ended_at || run.started_at || '',
    runId: Number.isSafeInteger(id) ? id : null,
    memberId: run.member?.id ?? run.member_id ?? null,
    memberName: run.member?.name ?? null,
    teamId: run.team?.id ?? run.team_id ?? null,
    origin: 'system',
    status,
    canReply: false,
    hasYesNo: false,
  };
}

export function makeSystemNotice(id, text, at = new Date().toISOString()) {
  return {
    key: `sys:${id}`,
    numericId: 0,
    category: 'system',
    direction: 'system',
    kind: 'system',
    author: 'System',
    text: String(text),
    at,
    runId: null,
    memberId: null,
    memberName: null,
    teamId: null,
    origin: 'system',
    status: null,
    canReply: false,
    hasYesNo: false,
  };
}

export function mergeThreadItems(existing = [], incoming = []) {
  const byKey = new Map();
  for (const item of existing) {
    if (item?.key) byKey.set(item.key, item);
  }
  for (const item of incoming) {
    if (item?.key) byKey.set(item.key, item);
  }
  return [...byKey.values()].sort((a, b) => {
    const timeDiff = parseTimeMs(a.at) - parseTimeMs(b.at);
    if (timeDiff !== 0) return timeDiff;
    if (a.numericId !== b.numericId) return a.numericId - b.numericId;
    return String(a.key).localeCompare(String(b.key));
  });
}

// ---- Composer syntax parser (pure) -----------------------------------------------------

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMentions(text, { members = [], teams = [], personas = [] } = {}) {
  const matches = [];

  // Explicit run mentions: @persona#123 or @mod/persona#123
  const runRe = /(^|[^\p{L}\p{N}_])@([\p{L}\p{N}_/-]+)#([1-9]\d*)(?=$|[^\p{L}\p{N}_-])/gimu;
  for (const match of text.matchAll(runRe)) {
    const start = match.index + match[1].length;
    const end = match.index + match[0].length;
    matches.push({ type: 'run', priority: 0, runId: Number(match[3]), name: match[2], start, end });
  }

  // Named candidates: members > teams > personas, longest names first.
  const candidates = [
    ...members.filter((m) => m?.name).map((member) => ({ type: 'member', priority: 1, name: member.name, member })),
    ...teams.filter((t) => t?.name).map((team) => ({ type: 'team', priority: 2, name: team.name, team })),
    ...personas.filter((p) => p?.name).map((persona) => ({ type: 'persona', priority: 3, name: persona.name, persona })),
  ];

  for (const candidate of candidates) {
    const escaped = escapeRegex(candidate.name);
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?=$|[^\\p{L}\\p{N}_/-])`, 'gimu');
    for (const match of text.matchAll(re)) {
      const start = match.index + match[1].length;
      const end = match.index + match[0].length;
      matches.push({ ...candidate, start, end });
    }
  }

  // Sort by earliest start, then longest span, then type priority (run > member > team > persona).
  matches.sort((a, b) => (
    a.start - b.start
    || (b.end - b.start) - (a.end - a.start)
    || a.priority - b.priority
  ));

  const nonOverlapping = [];
  for (const item of matches) {
    if (!nonOverlapping.some((other) => item.start < other.end && item.end > other.start)) {
      nonOverlapping.push(item);
    }
  }
  return nonOverlapping;
}

function stripMentions(text, found) {
  let out = text;
  for (const item of [...found].reverse()) {
    out = out.slice(0, item.start) + out.slice(item.end);
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Parse composer input into a registry operation plan:
 * - `@name#123 text` or replying to an agent message -> `run_say` (works in team & session threads)
 * - session threads reject everything else (read-only)
 * - `@Member text` -> `member_say` (author = viewerName)
 * - `@Team text` -> `team_say` (author = viewerName)
 * - `@persona text` -> `agent_start` (with notify = `team:<threadTeamId>`)
 * - plain text or reply to a team message -> `team_say` to the thread's team
 */
export function parseComposerInput({
  text,
  reply = null,
  thread = null,
  teams = [],
  members = [],
  personas = [],
  sessionRunIds = null,
  viewerName = DEFAULT_VIEWER_NAME,
} = {}) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Message must not be empty.' };
  }
  if (!thread) {
    return { ok: false, error: 'Select a thread first.' };
  }

  const author = sanitizeViewerName(viewerName);
  const found = findMentions(raw, { members, teams, personas });
  const body = stripMentions(raw, found);
  const allowedSessionRuns = sessionRunIds instanceof Set
    ? sessionRunIds
    : Array.isArray(sessionRunIds)
      ? new Set(sessionRunIds.map(Number))
      : null;

  // 1. Explicit @name#123 run answer
  const runMention = found.find((item) => item.type === 'run');
  if (runMention) {
    if (!body) {
      return { ok: false, error: 'Message text is required after mention.' };
    }
    if (thread.kind === 'session' && allowedSessionRuns && !allowedSessionRuns.has(runMention.runId)) {
      return { ok: false, error: `Run #${runMention.runId} is not in this session.` };
    }
    return {
      ok: true,
      action: { type: 'run_say', runId: runMention.runId, message: body },
    };
  }

  // 2. Reply to an agent message -> answer that run
  const replyRunId = reply?.runId ?? reply?.run_id ?? null;
  if (reply && (reply.category === 'agent' || reply.author_kind === 'agent') && Number.isSafeInteger(Number(replyRunId))) {
    const runId = Number(replyRunId);
    if (thread.kind === 'session' && allowedSessionRuns && !allowedSessionRuns.has(runId)) {
      return { ok: false, error: `Run #${runId} is not in this session.` };
    }
    return {
      ok: true,
      action: { type: 'run_say', runId, message: trimmed },
    };
  }

  // 3. Session threads are read-only except for replies to agent messages or @persona#id
  if (thread.kind === 'session') {
    return {
      ok: false,
      error: 'Session threads are read-only: reply to an agent message or use @persona#id to answer.',
    };
  }

  const threadTeam = teams.find((t) => String(t.id) === String(thread.teamId))
    ?? (thread.teamId ? { id: thread.teamId, name: thread.title || thread.teamId } : null);

  // 4. @Member text -> member_say
  const memberMention = found.find((item) => item.type === 'member');
  if (memberMention) {
    if (!body) {
      return { ok: false, error: 'Message text is required after mention.' };
    }
    const { member } = memberMention;
    return {
      ok: true,
      action: {
        type: 'member_say',
        memberId: member.id,
        memberName: member.name,
        teamId: member.team_id ?? null,
        text: body,
        author,
        crossThread: String(member.team_id ?? '') !== String(threadTeam?.id ?? ''),
      },
    };
  }

  // 5. @Team text -> team_say
  const teamMention = found.find((item) => item.type === 'team');
  if (teamMention) {
    if (!body) {
      return { ok: false, error: 'Message text is required after mention.' };
    }
    const { team } = teamMention;
    return {
      ok: true,
      action: {
        type: 'team_say',
        teamId: team.id,
        teamName: team.name,
        text: body,
        author,
        crossThread: String(team.id) !== String(threadTeam?.id ?? ''),
      },
    };
  }

  // 6. @persona text -> agent_start
  const personaMention = found.find((item) => item.type === 'persona');
  if (personaMention) {
    if (!body) {
      return { ok: false, error: 'Message text is required after mention.' };
    }
    return {
      ok: true,
      action: {
        type: 'agent_start',
        persona: personaMention.persona.name,
        task: body,
        notify: threadTeam ? `team:${threadTeam.id}` : null,
        requestedBy: author,
      },
    };
  }

  // 7. Plain text (or replying to a team/member/human message) -> team_say to the thread's team
  if (!threadTeam) {
    return { ok: false, error: 'No team is available for this thread.' };
  }
  return {
    ok: true,
    action: {
      type: 'team_say',
      teamId: threadTeam.id,
      teamName: threadTeam.name,
      text: trimmed,
      author,
      crossThread: false,
    },
  };
}

/** Build @-mention autocomplete options for the current cursor position. */
export function mentionSuggestions({
  value = '',
  cursorPos = value.length,
  threadKind = 'team',
  members = [],
  teams = [],
  personas = [],
  runs = [],
  limit = 8,
} = {}) {
  const before = String(value).slice(0, cursorPos);
  const match = /(?:^|\s)@([\p{L}\p{N}_/# -]*)$/u.exec(before);
  if (!match) return { active: false, start: -1, options: [] };

  const needle = `@${match[1].toLowerCase()}`;
  const raw = threadKind === 'session'
    ? runs.map((run) => ({ value: `@${run.name}#${run.id}`, type: 'run' }))
    : [
      ...members.filter((m) => m?.name).map((m) => ({ value: `@${m.name}`, type: 'member' })),
      ...teams.filter((t) => t?.name).map((t) => ({ value: `@${t.name}`, type: 'team' })),
      ...personas.filter((p) => p?.name).map((p) => ({ value: `@${p.name}`, type: 'persona' })),
      ...runs.map((run) => ({ value: `@${run.name}#${run.id}`, type: 'run' })),
    ];

  const seen = new Set();
  const options = [];
  for (const item of raw) {
    const key = item.value.toLowerCase();
    if (seen.has(key) || !key.startsWith(needle)) continue;
    seen.add(key);
    options.push(item);
    if (options.length >= limit) break;
  }

  return {
    active: options.length > 0,
    start: before.length - match[1].length - 1,
    options,
  };
}

// ---- Team header model (pure) ----------------------------------------------------------

export function buildTeamHeaderModel(overview) {
  if (!overview) return null;
  const metric = overview.metric
    ? {
      id: overview.metric.id ?? null,
      name: overview.metric.name || 'Metric',
      latest: overview.metric.latest ?? null,
      previous: overview.metric.previous ?? null,
      error: overview.metric.last_error ?? null,
      summaryText: `${overview.metric.latest ?? 'No value yet'} (previous: ${overview.metric.previous ?? 'none'})`,
    }
    : null;

  const members = (overview.members ?? []).map((m) => {
    const today = Array.isArray(m.today) ? m.today : [];
    const label = `${m.name}${m.lead ? ' (lead)' : ''}${m.role ? ` · ${m.role}` : ''}`;
    const todayItems = today
      .map((r) => r.summary || r.task || r.status)
      .filter(Boolean);
    const lastSuccessfulSummary = m.last_successful
      ? `${m.last_successful.status}${m.last_successful.summary ? ` · ${m.last_successful.summary}` : ''}`
      : '';
    return {
      id: m.id,
      name: m.name,
      role: m.role ?? null,
      lead: Boolean(m.lead),
      paused: Boolean(m.paused_at),
      label,
      today,
      todayCount: today.length,
      todaySummary: todayItems.length ? todayItems.join('; ') : 'No completed work today',
      lastSuccessfulSummary,
      latestFailedAt: m.latest_failed_at ?? null,
    };
  });

  const questions = (overview.questions ?? []).map((q) => ({
    id: q.id,
    source: q.source ?? 'team',
    taskId: q.task_id ?? null,
    task: q.task ?? null,
    text: String(q.text ?? ''),
    at: q.at ?? null,
  }));

  const proposals = (overview.proposals ?? []).map((p) => ({
    id: p.id,
    memberId: p.member_id,
    memberName: p.member_name ?? p.member_id,
    text: String(p.text ?? ''),
    preview: String(p.text ?? '').slice(0, 160),
  }));

  const rounds = overview.working?.rounds ?? [];
  const agents = overview.working?.agents ?? [];
  const count = Number(overview.working?.count ?? (rounds.length + agents.length));
  const workingLabel = count > 0 ? `${count} working` : '';

  return {
    id: overview.id,
    name: overview.name,
    goal: overview.goal || 'No goal set',
    hasGoal: Boolean(overview.goal),
    paused: Boolean(overview.paused ?? overview.paused_at),
    pausedAt: overview.paused_at ?? null,
    isCoordinator: Boolean(overview.is_coordinator),
    status: overview.status ?? null,
    metric,
    members,
    questions,
    proposals,
    working: {
      count,
      label: workingLabel,
      rounds,
      agents,
    },
  };
}
