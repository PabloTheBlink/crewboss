import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { startMcpServer } from '../src/mcp.js';
import { buildRegistrySchema, OPERATION_BY_MCP } from '../src/operations.js';
import { makeRoutes, startServer } from '../src/server.js';
import { openStore } from '../src/store.js';
import {
  SESSION_WINDOW_MS,
  buildTeamHeaderModel,
  buildThreadList,
  countUnreadConversation,
  filterThreadItems,
  getActivityPref,
  getReadCursor,
  isConversationItem,
  isInteractiveSessionNotify,
  isThreadUnread,
  makeSystemNotice,
  markAllThreadsRead,
  markThreadRead,
  mentionSuggestions,
  mergeThreadItems,
  normalizeMemberMessage,
  normalizeRoundItem,
  normalizeRunEvent,
  normalizeTeamMessage,
  parseComposerInput,
  setActivityPref,
  setReadCursor,
  sessionThreadId,
  teamThreadId,
} from '../web/chat-model.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink } from './helpers.js';

function fakeStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    map,
  };
}

// ---- Composer parsing (all forms, errors, session read-only rules) ----------------------

test('composer parses plain text, @Member, @Team, @persona, @persona#id, and replies', () => {
  const teams = [
    { id: 't1', name: 'Platform' },
    { id: 't2', name: 'Growth' },
  ];
  const members = [
    { id: 'm1', name: 'Alice', team_id: 't1', lead: true },
    { id: 'm2', name: 'Bob Smith', team_id: 't1', lead: false },
    { id: 'm3', name: 'Cara', team_id: 't2', lead: true },
  ];
  const personas = [
    { name: 'dev' },
    { name: 'modx/reviewer' },
  ];
  const teamThread = { id: 'team:t1', kind: 'team', teamId: 't1', title: 'Platform' };

  // Plain text -> team_say to the thread's team
  const plain = parseComposerInput({
    text: 'What shipped today?',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.deepEqual(plain, {
    ok: true,
    action: { type: 'team_say', teamId: 't1', teamName: 'Platform', text: 'What shipped today?', author: 'Owner', crossThread: false },
  });

  // @Member text (including multi-word member name) -> member_say with viewer display name
  const toMember = parseComposerInput({
    text: '@Bob Smith check the failing job',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.deepEqual(toMember, {
    ok: true,
    action: {
      type: 'member_say',
      memberId: 'm2',
      memberName: 'Bob Smith',
      teamId: 't1',
      text: 'check the failing job',
      author: 'Owner',
      crossThread: false,
    },
  });

  // Cross-thread @Member sets crossThread: true
  const crossMember = parseComposerInput({
    text: '@Cara review the funnel',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.equal(crossMember.ok, true);
  assert.equal(crossMember.action.type, 'member_say');
  assert.equal(crossMember.action.memberId, 'm3');
  assert.equal(crossMember.action.crossThread, true);

  // @Team text when not a member -> team_say with crossThread
  const toOtherTeam = parseComposerInput({
    text: '@Growth check signup drop',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.deepEqual(toOtherTeam, {
    ok: true,
    action: { type: 'team_say', teamId: 't2', teamName: 'Growth', text: 'check signup drop', author: 'Owner', crossThread: true },
  });

  // @persona text -> agent_start with notify = team:<id>
  const toPersona = parseComposerInput({
    text: '@dev audit the API routes',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.deepEqual(toPersona, {
    ok: true,
    action: {
      type: 'agent_start',
      persona: 'dev',
      task: 'audit the API routes',
      notify: 'team:t1',
      requestedBy: 'Owner',
    },
  });

  // @mod/persona text -> agent_start
  const toModPersona = parseComposerInput({
    text: '@modx/reviewer check patch',
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.equal(toModPersona.ok, true);
  assert.equal(toModPersona.action.type, 'agent_start');
  assert.equal(toModPersona.action.persona, 'modx/reviewer');
  assert.equal(toModPersona.action.task, 'check patch');

  // @persona#123 text -> run_say
  const toRun = parseComposerInput({
    text: '@dev#123 use the main branch',
    thread: teamThread,
    teams,
    members,
    personas,
  });
  assert.deepEqual(toRun, {
    ok: true,
    action: { type: 'run_say', runId: 123, message: 'use the main branch' },
  });

  // Replying to an agent message -> run_say
  const replyAgent = parseComposerInput({
    text: 'Go ahead with option B',
    reply: { category: 'agent', runId: 77 },
    thread: teamThread,
    teams,
    members,
    personas,
  });
  assert.deepEqual(replyAgent, {
    ok: true,
    action: { type: 'run_say', runId: 77, message: 'Go ahead with option B' },
  });

  // Replying to a team message -> team_say
  const replyTeam = parseComposerInput({
    text: 'Yes',
    reply: { category: 'team', teamId: 't1', kind: 'question' },
    thread: teamThread,
    teams,
    members,
    personas,
    viewerName: 'Owner',
  });
  assert.deepEqual(replyTeam, {
    ok: true,
    action: { type: 'team_say', teamId: 't1', teamName: 'Platform', text: 'Yes', author: 'Owner', crossThread: false },
  });

  // Email address containing @ is NOT treated as a mention
  const withEmail = parseComposerInput({
    text: 'Contact dev@example.com for access',
    thread: teamThread,
    teams,
    members,
    personas,
  });
  assert.equal(withEmail.ok, true);
  assert.equal(withEmail.action.type, 'team_say');
  assert.equal(withEmail.action.text, 'Contact dev@example.com for access');
});

test('composer enforces errors and session thread read-only rules', () => {
  const teams = [{ id: 't1', name: 'Platform' }];
  const members = [{ id: 'm1', name: 'Alice', team_id: 't1' }];
  const personas = [{ name: 'dev' }];
  const teamThread = { id: 'team:t1', kind: 'team', teamId: 't1', title: 'Platform' };
  const sessionThread = { id: 'session:uds:/tmp/s1.sock', kind: 'session', session: 'uds:/tmp/s1.sock', title: 'Session s1' };

  // Empty / whitespace input fails.
  assert.equal(parseComposerInput({ text: '   ', thread: teamThread, teams, members, personas }).ok, false);
  // Missing thread fails.
  assert.equal(parseComposerInput({ text: 'Hello', thread: null, teams, members, personas }).ok, false);
  // Mention with no text after it fails.
  for (const input of ['@Alice', '@Platform   ', '@dev', '@dev#42  ']) {
    const res = parseComposerInput({ text: input, thread: teamThread, teams, members, personas });
    assert.equal(res.ok, false, input);
    assert.match(res.error, /required after mention/);
  }

  // Session thread rejects plain text, @Member, @Team, @persona, and non-agent replies.
  for (const input of ['Hello', '@Alice hi', '@Platform hi', '@dev run tests']) {
    const res = parseComposerInput({ text: input, thread: sessionThread, teams, members, personas, sessionRunIds: [10] });
    assert.equal(res.ok, false, input);
    assert.match(res.error, /read-only/i);
  }
  const badReply = parseComposerInput({
    text: 'Yes',
    reply: { category: 'human' },
    thread: sessionThread,
    teams,
    members,
    personas,
    sessionRunIds: [10],
  });
  assert.equal(badReply.ok, false);
  assert.match(badReply.error, /read-only/i);

  // Session thread allows replying to an agent message in this session.
  const okReply = parseComposerInput({
    text: 'Continue with tests',
    reply: { category: 'agent', runId: 10 },
    thread: sessionThread,
    teams,
    members,
    personas,
    sessionRunIds: [10],
  });
  assert.deepEqual(okReply, { ok: true, action: { type: 'run_say', runId: 10, message: 'Continue with tests' } });

  // Session thread allows @persona#id for a run in this session, rejects a run outside this session.
  const okRun = parseComposerInput({
    text: '@dev#10 approved',
    thread: sessionThread,
    teams,
    members,
    personas,
    sessionRunIds: [10],
  });
  assert.deepEqual(okRun, { ok: true, action: { type: 'run_say', runId: 10, message: 'approved' } });

  const wrongRun = parseComposerInput({
    text: '@dev#99 approved',
    thread: sessionThread,
    teams,
    members,
    personas,
    sessionRunIds: [10],
  });
  assert.equal(wrongRun.ok, false);
  assert.match(wrongRun.error, /not in this session/);

  // Mention autocomplete suggests members/teams/personas/runs in team thread, and only runs in session thread.
  const teamSug = mentionSuggestions({
    value: 'Ask @d',
    cursorPos: 6,
    threadKind: 'team',
    members,
    teams,
    personas,
    runs: [{ id: 10, name: 'dev' }],
  });
  assert.equal(teamSug.active, true);
  assert.deepEqual(teamSug.options.map((o) => o.value), ['@dev', '@dev#10']);

  const sessSug = mentionSuggestions({
    value: '@d',
    cursorPos: 2,
    threadKind: 'session',
    members,
    teams,
    personas,
    runs: [{ id: 10, name: 'dev' }],
  });
  assert.deepEqual(sessSug.options, [{ value: '@dev#10', type: 'run' }]);
});

// ---- Thread ordering & 24h session window -----------------------------------------------

test('thread ordering puts coordinator team first, other teams by latest activity, then interactive sessions within 24h', () => {
  const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
  const teams = [
    { id: 't1', name: 'Alpha', last_message_at: '2026-12-13T09:00:00.000Z', last_message_id: 10, updated_at: '2026-12-13T08:00:00.000Z' },
    { id: 't2', name: 'Chief', last_message_at: '2026-12-12T08:00:00.000Z', last_message_id: 5, updated_at: '2026-12-12T08:00:00.000Z' },
    { id: 't3', name: 'Bravo', last_message_at: '2026-12-13T11:30:00.000Z', last_message_id: 14, updated_at: '2026-12-13T11:30:00.000Z' },
  ];
  const events = [
    // Interactive uds: session 2h ago -> included
    { id: 101, run_id: 1, notify: 'uds:/tmp/claude-1111.sock', kind: 'started', message: 'dev@repo: Fix bug', at: '2026-12-13T10:00:00.000Z' },
    // Named interactive session 30m ago -> included and sorted before older session
    { id: 102, run_id: 2, notify: 'pair-session', kind: 'started', message: 'dev@repo: Refactor auth', at: '2026-12-13T11:30:00.000Z' },
    // Interactive session 24h + 1ms ago -> excluded
    { id: 100, run_id: 3, notify: 'uds:/tmp/old.sock', kind: 'finished', message: 'ok', at: new Date(nowMs - SESSION_WINDOW_MS - 1).toISOString() },
    // Exact 24h boundary -> still included
    { id: 103, run_id: 4, notify: 'boundary-session', kind: 'note', message: 'edge', at: new Date(nowMs - SESSION_WINDOW_MS).toISOString() },
    // Internal owners (team:/task:/member:/run:) -> never become session threads
    { id: 104, run_id: 5, notify: 'team:t1', kind: 'started', message: 'x', at: '2026-12-13T11:50:00.000Z' },
    { id: 105, run_id: 6, notify: 'task:deadbeef', kind: 'started', message: 'x', at: '2026-12-13T11:50:00.000Z' },
    { id: 106, run_id: 7, notify: 'member:m1', kind: 'started', message: 'x', at: '2026-12-13T11:50:00.000Z' },
    { id: 107, run_id: 8, notify: 'run:1', kind: 'started', message: 'x', at: '2026-12-13T11:50:00.000Z' },
  ];
  const runningRuns = [
    { id: 20, kind: 'team', team_id: 't3', status: 'running' },
    { id: 21, kind: 'agent', notify: 'team:t3', status: 'running' },
    { id: 22, kind: 'agent', notify: 'pair-session', status: 'running' },
  ];

  assert.equal(isInteractiveSessionNotify('uds:/tmp/a.sock'), true);
  assert.equal(isInteractiveSessionNotify('pair-session'), true);
  assert.equal(isInteractiveSessionNotify('team:t1'), false);
  assert.equal(isInteractiveSessionNotify('task:12345678'), false);
  assert.equal(isInteractiveSessionNotify('member:m1'), false);
  assert.equal(isInteractiveSessionNotify('run:42'), false);
  assert.equal(isInteractiveSessionNotify(''), false);

  const list = buildThreadList({
    teams,
    events,
    runningRuns,
    coordinatorTeam: 'Chief',
    nowMs,
  });

  assert.deepEqual(list.map((t) => t.id), [
    teamThreadId('t2'), // Coordinator first despite oldest activity
    teamThreadId('t3'), // Latest team activity (11:30)
    teamThreadId('t1'), // Older team activity (09:00)
    sessionThreadId('pair-session'), // Newest session (11:30)
    sessionThreadId('uds:/tmp/claude-1111.sock'), // Session (10:00)
    sessionThreadId('boundary-session'), // Exact 24h edge
  ]);
  assert.equal(list[0].isCoordinator, true);
  assert.equal(list[1].workingCount, 2);
  assert.equal(list[3].workingCount, 1);
  assert.equal(list[3].subtitle, 'Refactor auth');
});

// ---- Unread logic & viewer display name -------------------------------------------------

test('unread markers persist monotonically per thread, ignore activity items, and support Mark all read', () => {
  const storage = fakeStorage();
  const threads = [
    { id: 'team:t1', kind: 'team', lastMessageId: 12 },
    { id: 'team:t2', kind: 'team', lastMessageId: 25 },
    { id: 'session:s1', kind: 'session', lastMessageId: 40 },
  ];

  // Unread when cursor is 0
  assert.equal(getReadCursor(storage, 'team:t1'), 0);
  assert.equal(isThreadUnread(threads[0], getReadCursor(storage, 'team:t1')), true);

  // Opening a thread marks it read; monotonic cursor never goes backwards.
  assert.equal(markThreadRead(storage, 'team:t1', 12), 12);
  assert.equal(isThreadUnread(threads[0], getReadCursor(storage, 'team:t1')), false);
  assert.equal(setReadCursor(storage, 'team:t1', 5), 12);
  assert.equal(getReadCursor(storage, 'team:t1'), 12);

  // Unread conversation count ignores round/agent/system activity items.
  const items = [
    normalizeTeamMessage({ id: 11, direction: 'out', kind: 'message', text: 'old', at: '2026-12-13T10:00:00Z' }),
    normalizeTeamMessage({ id: 13, direction: 'out', kind: 'message', text: 'new team', at: '2026-12-13T10:01:00Z' }),
    normalizeMemberMessage({ id: 14, direction: 'out', kind: 'message', text: 'new member', at: '2026-12-13T10:02:00Z' }),
    normalizeRunEvent({ id: 15, run_id: 9, run_name: 'dev', direction: 'out', kind: 'note', message: 'agent note', at: '2026-12-13T10:03:00Z' }),
    normalizeRoundItem({ id: 16, kind: 'team', name: 'Alpha', status: 'ok', summary: 'done', ended_at: '2026-12-13T10:04:00Z' }),
    makeSystemNotice(1, 'Sent to Bob', '2026-12-13T10:05:00Z'),
  ];
  assert.equal(countUnreadConversation(items, 12), 2);

  // Mark all read clears all threads.
  markAllThreadsRead(storage, threads);
  for (const t of threads) {
    assert.equal(isThreadUnread(t, getReadCursor(storage, t.id)), false, t.id);
  }
});

// ---- Activity filter & message normalization --------------------------------------------

test('activity filter hides round/agent/system entries by default in team threads and remembers preference per thread', () => {
  const storage = fakeStorage();
  const items = mergeThreadItems([], [
    normalizeTeamMessage({ id: 1, direction: 'in', kind: 'message', origin: 'user', author: 'Owner', text: 'Hi', at: '2026-12-13T10:00:00Z' }),
    normalizeTeamMessage({ id: 2, direction: 'out', kind: 'question', text: 'Deploy now?', at: '2026-12-13T10:01:00Z' }, { teamName: 'Platform' }),
    normalizeMemberMessage({ id: 3, direction: 'out', kind: 'message', text: 'Ready', at: '2026-12-13T10:02:00Z' }, { memberName: 'Bob' }),
    normalizeRoundItem({ id: 4, kind: 'team', name: 'Platform', status: 'ok', summary: 'Reviewed', ended_at: '2026-12-13T10:03:00Z' }),
    normalizeRunEvent({ id: 5, run_id: 9, run_name: 'dev', direction: 'out', kind: 'note', message: 'Tests pass', at: '2026-12-13T10:04:00Z' }),
    makeSystemNotice(1, 'Launched @dev (#9)', '2026-12-13T10:05:00Z'),
  ]);

  assert.equal(items[1].hasYesNo, true);
  assert.equal(isConversationItem(items[0]), true);
  assert.equal(isConversationItem(items[1]), true);
  assert.equal(isConversationItem(items[2]), true);
  assert.equal(isConversationItem(items[3]), false);
  assert.equal(isConversationItem(items[4]), false);
  assert.equal(isConversationItem(items[5]), false);

  const defaultTeam = filterThreadItems(items, { showActivity: false, threadKind: 'team' });
  assert.deepEqual(defaultTeam.map((i) => i.category), ['human', 'team', 'member']);

  const withActivity = filterThreadItems(items, { showActivity: true, threadKind: 'team' });
  assert.equal(withActivity.length, 6);

  // Session thread shows agent events by default.
  const sessionItems = filterThreadItems([items[4], items[5]], { showActivity: false, threadKind: 'session' });
  assert.deepEqual(sessionItems.map((i) => i.category), ['agent']);

  // Activity toggle preference is persisted independently per thread.
  assert.equal(getActivityPref(storage, 'team:t1'), false);
  setActivityPref(storage, 'team:t1', true);
  assert.equal(getActivityPref(storage, 'team:t1'), true);
  assert.equal(getActivityPref(storage, 'team:t2'), false);

  // Merging deduplicates by key and updates round status in place.
  const updated = mergeThreadItems(items, [
    normalizeRoundItem({ id: 4, kind: 'team', name: 'Platform', status: 'issues', summary: 'Updated', ended_at: '2026-12-13T10:03:00Z' }),
  ]);
  assert.equal(updated.length, items.length);
  assert.equal(updated.find((i) => i.key === 'round:4').text, 'issues · Updated');
});

test('incoming message normalizers fall back to User when author is null or undefined and keep explicit authors', () => {
  assert.equal(
    normalizeTeamMessage({ id: 1, direction: 'in', kind: 'message', origin: 'user', author: null, text: 'Legacy', at: '2026-12-13T10:00:00Z' }, { teamName: 'Platform' }).author,
    'User',
  );
  assert.equal(
    normalizeTeamMessage({ id: 2, direction: 'in', kind: 'message', origin: 'system', text: 'System notice', at: '2026-12-13T10:01:00Z' }, { teamName: 'Platform' }).author,
    'User',
  );
  assert.equal(
    normalizeTeamMessage({ id: 3, direction: 'in', kind: 'message', origin: 'user', author: 'Alice', text: 'Hi', at: '2026-12-13T10:02:00Z' }, { teamName: 'Platform' }).author,
    'Alice',
  );

  assert.equal(
    normalizeMemberMessage({ id: 4, direction: 'in', kind: 'message', author: null, text: 'Ping', at: '2026-12-13T10:03:00Z' }, { memberName: 'Bob' }).author,
    'User → @Bob',
  );
  assert.equal(
    normalizeMemberMessage({ id: 5, direction: 'in', kind: 'message', text: 'Ping 2', at: '2026-12-13T10:04:00Z' }, { memberName: 'Bob' }).author,
    'User → @Bob',
  );
  assert.equal(
    normalizeMemberMessage({ id: 6, direction: 'in', kind: 'message', author: 'Alice', text: 'Ping 3', at: '2026-12-13T10:05:00Z' }, { memberName: 'Bob' }).author,
    'Alice → @Bob',
  );

  assert.equal(
    normalizeRunEvent({ id: 7, run_id: 9, run_name: 'dev', direction: 'in', kind: 'reply', author: null, message: 'Continue', at: '2026-12-13T10:06:00Z' }).author,
    'User',
  );
  assert.equal(
    normalizeRunEvent({ id: 8, run_id: 9, run_name: 'dev', direction: 'in', kind: 'reply', message: 'Continue 2', at: '2026-12-13T10:07:00Z' }).author,
    'User',
  );
  assert.equal(
    normalizeRunEvent({ id: 9, run_id: 9, run_name: 'dev', direction: 'in', kind: 'reply', author: 'Alice', message: 'Continue 3', at: '2026-12-13T10:08:00Z' }).author,
    'Alice',
  );
});

// ---- Header model -----------------------------------------------------------------------

test('buildTeamHeaderModel shapes goal, metric, members today, questions, proposals, and working count', () => {
  const header = buildTeamHeaderModel({
    id: 't1',
    name: 'Platform',
    goal: 'Keep latency low',
    paused: true,
    paused_at: '2026-12-13T10:00:00Z',
    is_coordinator: true,
    metric: { id: 'w1', name: 'p95_ms', latest: '120ms', previous: '145ms', last_error: null },
    members: [
      {
        id: 'm1', name: 'Alice', role: 'lead', lead: true, paused_at: null,
        today: [],
        last_successful: { id: 1, status: 'ok', summary: 'Checked queue', ended_at: '2026-12-13T09:00:00Z' },
        latest_failed_at: '2026-12-13T10:00:00Z',
      },
      {
        id: 'm2', name: 'Bob', role: 'dev', lead: false, paused_at: null,
        today: [{ id: 2, status: 'ok', summary: 'Fixed cache bug', task: null }],
      },
    ],
    questions: [{ id: 11, source: 'team', text: 'Ship v2?', at: '2026-12-13T10:10:00Z' }],
    proposals: [{ id: 3, member_id: 'm2', member_name: 'Bob', text: 'Add benchmark step before merging.' }],
    working: { count: 2, rounds: [{ id: 20, kind: 'team', name: 'Platform' }], agents: [{ id: 21, kind: 'agent', name: 'dev' }] },
  });

  assert.equal(header.goal, 'Keep latency low');
  assert.equal(header.paused, true);
  assert.equal(header.isCoordinator, true);
  assert.equal(header.metric.summaryText, '120ms (previous: 145ms)');
  assert.equal(header.members[0].lastSuccessfulSummary, 'ok · Checked queue');
  assert.equal(header.members[0].latestFailedAt, '2026-12-13T10:00:00Z');
  assert.equal(header.members[1].todaySummary, 'Fixed cache bug');
  assert.equal(header.questions.length, 1);
  assert.equal(header.proposals[0].memberName, 'Bob');
  assert.equal(header.working.count, 2);
  assert.equal(header.working.label, '2 working');
});

// ---- New registry operation: team_overview & agent_start notify -------------------------

test('team_overview registry operation exposes schema, annotations, HTTP, CLI, and MCP with full header data', async (t) => {
  const ws = makeWorkspace({ policy: { coordinator_team: 'Platform' }, server: { host: '127.0.0.1', port: 0, public_url: null } });
  const cfg = loadConfig(ws.configPath);
  const store = openStore(ws.root);

  // Verify schema and annotations
  const op = OPERATION_BY_MCP.get('team_overview');
  assert.ok(op, 'team_overview registered');
  assert.equal(op.group, 'team');
  assert.equal(op.view, 'detail');
  assert.deepEqual(op.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  const schema = buildRegistrySchema();
  const schemaEntry = schema.operations.find((entry) => entry.mcp === 'team_overview');
  assert.ok(schemaEntry);
  assert.deepEqual(schemaEntry.http, { method: 'GET', path: '/api/teams/:id/overview' });

  // Populate team with metric, members, today vs yesterday runs, questions, proposal, and running work.
  const now = new Date('2026-12-13T15:00:00.000Z');
  const todayIso = '2026-12-13T13:00:00.000Z';
  const yesterdayIso = '2026-12-12T10:00:00.000Z';

  const team = store.createTeam({ name: 'Platform', goal: 'Zero downtime', lead: 'Alice', lead_role: 'dev' });
  const bob = store.createMember({ name: 'Bob', team_id: team.id, role: 'dev' });

  // Metric watch with previous and latest values
  const watch = store.createWatch({ team_id: team.id, name: 'errors', command: 'echo 0', metric: true });
  store.recordWatchRun(watch.id, { output: '5', hash: 'h1', changed: true }, yesterdayIso);
  store.recordWatchRun(watch.id, { output: '1', hash: 'h2', changed: true }, todayIso);

  // Completed work: one yesterday (must NOT appear in today), one today (must appear in today)
  const oldRun = store.startRun({ kind: 'member', memberId: bob.id, name: 'Bob', startedAt: yesterdayIso });
  store.finishRun(oldRun, { status: 'ok', summary: 'Yesterday work', endedAt: yesterdayIso });
  const todayRun = store.startRun({ kind: 'member', memberId: bob.id, name: 'Bob', startedAt: todayIso });
  store.finishRun(todayRun, { status: 'ok', summary: 'Patched memory leak', endedAt: todayIso });

  // Lead successful run followed by a failed run
  const leadOk = store.startRun({ kind: 'team', teamId: team.id, memberId: team.lead.id, name: 'Platform', startedAt: yesterdayIso });
  store.finishRun(leadOk, { status: 'ok', summary: 'All green', endedAt: yesterdayIso });
  const leadFail = store.startRun({ kind: 'team', teamId: team.id, memberId: team.lead.id, name: 'Platform', startedAt: todayIso });
  store.finishRun(leadFail, { status: 'error', summary: 'Runner timeout', endedAt: todayIso });

  // Pending question on team + awaiting-reply recurring task question
  store.deliver('team', team.id, { direction: 'in', kind: 'message', text: 'Status?', at: yesterdayIso });
  store.deliver('team', team.id, { direction: 'out', kind: 'question', text: 'Approve rollout?', at: todayIso });
  const recTask = store.createTask({ title: 'Release check', member_id: bob.id, recurrence: 'adaptive', goal: 'Check' });
  store.deliver('task', recTask.id, { direction: 'out', kind: 'question', text: 'Tag v1.2?', at: todayIso });
  store.db.prepare('UPDATE tasks SET awaiting_reply = 1 WHERE id = ?').run(recTask.id);

  // Pending role proposal
  const proposal = store.createRoleProposal({ member_id: bob.id, text: 'Run linter before tests.' }, todayIso);

  // Active running round + running agent notified to this team
  const activeRound = store.startRun({ kind: 'team', teamId: team.id, name: 'Platform', startedAt: todayIso });
  const activeAgent = store.startRun({ kind: 'agent', name: 'dev', notify: `team:${team.id}`, startedAt: todayIso });

  const srv = await startServer(cfg, {
    createServer: fakeHttpServer,
    store,
    stderr: sink(),
    clock: () => now.getTime(),
    schedulerOptions: { pass: async () => 0 },
  });
  t.after(async () => {
    await srv.close();
    store.close();
  });

  // HTTP GET /api/teams/:id/overview
  const { token } = seedOwner(store);
  const authHeaders = { Authorization: `Bearer ${token}` };
  const res = await srv.server.dispatch('GET', `/api/teams/${team.id}/overview`, { headers: authHeaders });
  assert.equal(res.status, 200);
  const ov = res.json;
  assert.equal(ov.id, team.id);
  assert.equal(ov.goal, 'Zero downtime');
  assert.equal(ov.is_coordinator, true);
  assert.equal(ov.paused, false);
  assert.equal(ov.metric.name, 'errors');
  assert.equal(ov.metric.latest, '1');
  assert.equal(ov.metric.previous, '5');

  const bobOverview = ov.members.find((m) => m.name === 'Bob');
  assert.deepEqual(bobOverview.today.map((r) => r.summary), ['Patched memory leak']);
  const aliceOverview = ov.members.find((m) => m.name === 'Alice');
  assert.equal(aliceOverview.last_successful.summary, 'All green');
  assert.equal(aliceOverview.latest_failed_at, todayIso);

  assert.deepEqual(ov.questions.map((q) => [q.source, q.text]), [
    ['team', 'Approve rollout?'],
    ['task', 'Tag v1.2?'],
  ]);
  assert.deepEqual(ov.proposals.map((p) => p.id), [proposal.id]);
  assert.equal(ov.working.count, 2);
  assert.deepEqual(ov.working.rounds.map((r) => r.id), [activeRound]);
  assert.deepEqual(ov.working.agents.map((a) => a.id), [activeAgent]);

  // 404 on unknown team
  assert.equal((await srv.server.dispatch('GET', '/api/teams/missing0/overview', { headers: authHeaders })).status, 404);

  // CLI `team overview`
  const stdout = sink();
  const stderr = sink();
  const code = await main(['--config', ws.configPath, 'team', 'overview', 'Platform'], {
    env: {}, store, stdout, stderr,
  });
  assert.equal(code, 0, stderr.text());
  assert.match(stdout.text(), /Zero downtime/);
  assert.match(stdout.text(), /Metric \(errors\): 1 \(previous: 5\)/);
  assert.match(stdout.text(), /Approve rollout\?/);

  // MCP `team_overview`
  const stdin = new PassThrough();
  const mcpOut = sink();
  const done = startMcpServer(cfg, { stdin, stdout: mcpOut, stderr: sink(), store });
  stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'team_overview', arguments: { id: 'Platform' } } })}\n`);
  await done;
  const [{ result }] = mcpOut.text().trim().split('\n').map(JSON.parse);
  assert.equal(result.structuredContent.goal, 'Zero downtime');
  assert.equal(result.structuredContent.working.count, 2);
});

test('agent_start accepts optional notify and forwards --notify to the spawned agent process', async () => {
  const ws = makeWorkspace();
  const store = openStore(ws.root);
  const calls = [];
  const routes = makeRoutes({
    config: loadConfig(ws.configPath),
    store,
    spawn: (command, args, options) => { calls.push({ command, args, options }); return { pid: 5151, unref() {} }; },
  });
  try {
    const startRoute = routes.find(([m, p]) => m === 'POST' && p.test('/api/runs'));
    const [status, result] = await startRoute[2]([], new URLSearchParams(), {
      persona: 'dev',
      task: 'Inspect logs',
      notify: 'team:abc12345',
    });
    assert.equal(status, 202);
    assert.equal(store.getRun(result.run_id).notify, 'team:abc12345');
    const notifyIdx = calls[0].args.indexOf('--notify');
    assert.ok(notifyIdx >= 0);
    assert.equal(calls[0].args[notifyIdx + 1], 'team:abc12345');

    // Invalid notify with newline is rejected with 400.
    await assert.rejects(
      async () => startRoute[2]([], new URLSearchParams(), { persona: 'dev', task: 'Bad', notify: 'team:a\nb' }),
      (err) => err.status === 400,
    );
  } finally {
    store.close();
  }
});
