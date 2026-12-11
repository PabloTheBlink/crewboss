import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { runAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { isTaskDue } from '../src/recurring.js';
import { runMember, runRecurringTask, runTeam } from '../src/round.js';
import { openStore } from '../src/store.js';
import { answerWith, fakeLaunch, makeWorkspace, sink } from './helpers.js';

const retryAt = '2026-12-03T10:00:00.000Z';
const retryClock = () => Date.parse(retryAt);

for (const { kind, failure } of [
  { kind: 'task', failure: { returncode: 1, answer: '' } },
  { kind: 'member', failure: { error: new Error('launcher failed') } },
  { kind: 'team', failure: { answer: 'Finished without a JSON report' } },
]) {
  test(`${kind} round keeps a user message unread, backs off, and is due after the backoff, then reads it after a report`, async () => {
    const ws = makeWorkspace();
    const config = loadConfig(ws.configPath);
    const store = openStore(ws.root);
    try {
      const owner = kind === 'team'
        ? store.createTeam({ name: 'Research' }, retryAt)
        : kind === 'member'
          ? store.createMember({ name: 'Researcher' }, retryAt)
          : store.createTask({ title: 'Research', goal: 'Answer questions', recurrence: 'adaptive',
            member_id: store.createMember({ name: 'Researcher' }, retryAt).id,
            next_check_at: '2026-12-05T00:00:00.000Z' }, { now: retryAt });
      const runner = { task: runRecurringTask, member: runMember, team: runTeam }[kind];
      const due = (when = retryAt) => kind === 'task'
        ? isTaskDue(store.getTask(owner.id), new Date(when)) && !store.isInErrorBackoff('task', owner.id, { now: when })
        : kind === 'member' ? store.listDueMembers({ now: when }).some((m) => m.id === owner.id)
          : store.listDueTeams(when).some((t) => t.id === owner.id);
      const question = 'Which report should I use?';
      store.deliver(kind, owner.id, { direction: 'in', kind: 'message', text: question, at: retryAt });
      assert.equal(due(), true);

      const failed = fakeLaunch(failure);
      assert.equal(await runner(config, owner, { store, clock: retryClock, launch: failed, stdout: sink(), stderr: sink() }), 1);
      assert.match(failed.calls[0].prompt, /Which report should I use\?/);
      assert.equal(store.listRuns({ kind, limit: 1 })[0].status, 'error');
      assert.deepEqual(store.unreadMessages(kind, owner.id).map((m) => m.text), [question]);
      assert.equal(due(), false); // backing off after the error, message still unread
      assert.equal(due(new Date(Date.now() + 31 * 60_000).toISOString()), true);
      if (kind === 'team') assert.equal(store.undeliveredMessages().length, 0);

      const answered = fakeLaunch({ answer: answerWith({ status: kind === 'task' ? 'issues' : 'active',
        summary: 'Answered the question', messages: ['Use the weekly report.'] }) });
      assert.equal(await runner(config, owner, { store, clock: retryClock, launch: answered, stdout: sink(), stderr: sink() }), 0);
      assert.match(answered.calls[0].prompt, /Which report should I use\?/);
      assert.equal(store.listRuns({ kind, limit: 1 })[0].status, kind === 'task' ? 'issues' : 'ok');
      assert.equal(store.unreadMessages(kind, owner.id).length, 0);
    } finally {
      store.close();
    }
  });
}

test('done with a question stays open and delivers the question in member and task rounds', async () => {
  for (const kind of ['member', 'task']) {
    const ws = makeWorkspace();
    const config = loadConfig(ws.configPath);
    const store = openStore(ws.root);
    try {
      const member = store.createMember({ name: 'Researcher' }, retryAt);
      const owner = kind === 'member' ? member : store.createTask({ title: 'Research', goal: 'Answer questions',
        recurrence: 'adaptive', member_id: member.id, next_check_at: '2026-12-05T00:00:00.000Z' }, { now: retryAt });
      const runner = kind === 'member' ? runMember : runRecurringTask;
      const result = await runner(config, owner, {
        store, clock: retryClock,
        launch: fakeLaunch({ answer: answerWith({ status: 'done', summary: 'Work complete?', question: 'Can I close it?' }) }),
        stdout: sink(), stderr: sink(),
      });
      assert.equal(result, 0);
      assert.equal(store.listRuns({ kind, limit: 1 })[0].status, 'ok');
      assert.ok(store.listMessages(kind, owner.id).some((message) => message.kind === 'question' && message.text === 'Can I close it?'));
      assert.match(fs.readFileSync(path.join(store.listRuns({ kind, limit: 1 })[0].log_dir, 'agent.log'), 'utf8'), /keeping work open/);
      if (kind === 'task') assert.notEqual(store.getTask(owner.id).status, 'done');
    } finally {
      store.close();
    }
  }
});

test('team round does not deliver a repeated unanswered question within 24 hours', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  try {
    const team = store.createTeam({ name: 'Research', brief_at: null }, retryAt);
    store.deliver('team', team.id, {
      direction: 'in', kind: 'message', text: 'Need a deployment decision', origin: 'user', at: retryAt,
    });
    const first = fakeLaunch({
      answer: answerWith({ summary: 'Waiting on deployment window', question: 'Which deployment window should I use?' }),
    });
    assert.equal(await runTeam(config, team, { store, clock: retryClock, launch: first, stdout: sink() }), 0);
    assert.equal(store.undeliveredMessages().filter((message) => message.kind === 'question').length, 1);
    assert.equal(store.listPendingUserQuestions('team', team.id).length, 1);

    const later = Date.parse(retryAt) + 5 * 60_000;
    const second = fakeLaunch({
      answer: answerWith({ summary: 'Still waiting', question: '  which   deployment window should I use?  ' }),
    });
    assert.equal(await runTeam(config, team, {
      store, clock: () => later, launch: second, stdout: sink(),
    }), 0);
    assert.match(second.calls[0].prompt, /# Pending user questions[\s\S]*Which deployment window should I use\?/);
    assert.equal(store.undeliveredMessages().filter((message) => message.kind === 'question').length, 1);
    assert.ok(store.listMessages('team', team.id).some((message) =>
      message.kind === 'update' && message.text.includes('Question kept internal because it was suppressed')));
    const latestRun = store.listRuns({ kind: 'team', teamId: team.id, limit: 1 })[0];
    assert.match(fs.readFileSync(path.join(latestRun.log_dir, 'agent.log'), 'utf8'), /suppressed duplicate user question \(pending within 24 hours\)/);
  } finally {
    store.close();
  }
});

test('member prose answer is kept as an issues summary and logged', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  try {
    const member = store.createMember({ name: 'Researcher' }, retryAt);
    assert.equal(await runMember(config, member, {
      store, clock: retryClock,
      launch: fakeLaunch({ answer: 'I reviewed the code and made the requested changes.' }),
      stdout: sink(), stderr: sink(),
    }), 0);
    const run = store.listRuns({ kind: 'member', limit: 1 })[0];
    assert.equal(run.status, 'issues');
    assert.equal(run.summary, 'I reviewed the code and made the requested changes.');
    assert.match(fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8'), /no JSON report; prose answer kept as summary/);
  } finally {
    store.close();
  }
});

test('team round persists every quota-skipped candidate before any runner attempt', async () => {
  const ws = makeWorkspace({ tiers: {
    small: [{ tool: 'agy', model: 'flash' }, { tool: 'codex', model: 'gpt-luna' }],
    medium: [{ tool: 'agy', model: 'flash' }, { tool: 'codex', model: 'gpt-luna' }],
    large: [{ tool: 'agy', model: 'flash' }],
  } });
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  try {
    const team = store.createTeam({ name: 'Research', brief_at: null }, retryAt);
    let attempts = 0;
    const result = await runTeam(config, team, {
      store,
      quota: async () => '5h 99%',
      launch: async () => { attempts += 1; throw new Error('must not launch'); },
      stdout: sink(), stderr: sink(),
    });
    assert.equal(result, 0);
    assert.equal(attempts, 0);
    const run = store.listRuns({ kind: 'team', limit: 1 })[0];
    const log = fs.readFileSync(path.join(run.log_dir, 'agent.log'), 'utf8');
    assert.match(log, /Skipped candidate: tool=agy model=flash; reason=quota limit exceeded: 5h 99%/);
    assert.match(log, /Skipped candidate: tool=codex model=gpt-luna; reason=quota limit exceeded: 5h 99%/);
  } finally {
    store.close();
  }
});

test('single round pipeline executes agent, recurring task, member shift, and team round', async () => {
  const ws = makeWorkspace();
  const config = loadConfig(ws.configPath);
  const store = openStore(ws.root);
  try {
    const team = store.createTeam({ name: 'Ops', goal: 'Keep services up', lead: 'Alice', lead_role: 'dev' });
    const bob = store.createMember({ name: 'Bob', team_id: team.id, role: 'dev' });
    const task = store.createTask({
      title: 'Check queue',
      goal: 'Keep queue short',
      member_id: bob.id,
      every_minutes: 30,
      mode: 'read',
    });

    // 1. Agent run
    const agentLaunch = fakeLaunch({ answer: 'Agent finished.' });
    assert.equal(await runAgent(config, 'dev', 'Fix typo', { store, launch: agentLaunch, stdout: sink(), stderr: sink() }), 0);
    assert.equal(agentLaunch.calls.length, 1);

    // 2. Recurring task round (non-lead member -> routes message to lead as update & wakes team)
    const taskLaunch = fakeLaunch({
      answer: answerWith({
        status: 'active',
        summary: 'Queue healthy',
        actions: ['Checked depth'],
        messages: ['Queue has 2 items'],
        memory: ['Depth normally < 10'],
      }),
    });
    assert.equal(await runRecurringTask(config, task, { store, launch: taskLaunch, stdout: sink(), stderr: sink() }), 0);
    assert.equal(taskLaunch.calls.length, 1);

    // Non-lead recurring task message landed in lead's inbox as 'update' and woke the team.
    const leadInbox = store.unreadMessages('member', team.lead.id, { kind: 'update' });
    assert.equal(leadInbox.length, 1);
    assert.equal(leadInbox[0].author, 'Bob');
    assert.match(leadInbox[0].text, /Queue has 2 items/);
    assert.equal(store.pendingWakeReasons('team', team.id).length, 1);

    // 3. Member shift (non-lead member -> routes message to lead as update)
    store.deliver('member', bob.id, { direction: 'in', kind: 'message', text: 'Check logs' });
    const memberLaunch = fakeLaunch({
      answer: answerWith({
        status: 'active',
        summary: 'Checked logs',
        messages: ['No errors in logs'],
        memory: ['Log path is /var/log'],
      }),
    });
    assert.equal(await runMember(config, bob, { store, launch: memberLaunch, stdout: sink(), stderr: sink() }), 0);
    assert.equal(memberLaunch.calls.length, 1);
    const memberRun = store.listRuns({ kind: 'member', limit: 1 })[0];
    assert.equal(memberLaunch.calls[0].opts.env.CREWBOSS_RUN_ID, String(memberRun.id));
    assert.equal(store.unreadMessages('member', team.lead.id, { kind: 'update' }).length, 2);

    // 4. Team (lead) round consumes lead updates and replies to team thread
    const teamLaunch = fakeLaunch({
      answer: answerWith({
        status: 'active',
        summary: 'Relayed team status',
        messages: ['All green across Ops.'],
        memory: ['Daily checks running'],
      }),
    });
    assert.equal(await runTeam(config, team, { store, launch: teamLaunch, stdout: sink(), stderr: sink() }), 0);
    assert.equal(teamLaunch.calls.length, 1);
    const teamRun = store.listRuns({ kind: 'team', limit: 1 })[0];
    assert.equal(teamLaunch.calls[0].opts.env.CREWBOSS_RUN_ID, String(teamRun.id));
    assert.match(teamLaunch.calls[0].prompt, /Queue has 2 items/);
    assert.match(teamLaunch.calls[0].prompt, /No errors in logs/);

    // All four run kinds recorded in one unified `runs` table with prompt.txt written for each.
    const allRuns = store.listRuns({ limit: 20 });
    assert.deepEqual(allRuns.map((r) => r.kind).sort(), ['agent', 'member', 'task', 'team']);
    for (const r of allRuns) {
      assert.equal(r.status, 'ok');
      assert.ok(fs.existsSync(path.join(r.log_dir, 'prompt.txt')));
    }
    // Lead's recurring task messages go straight to the team thread.
    const leadTask = store.createTask({ title: 'Lead check', goal: 'Review KPIs', member_id: team.lead.id, recurrence: 'adaptive' });
    const leadTaskLaunch = fakeLaunch({
      answer: answerWith({ status: 'active', summary: 'KPIs up', messages: ['Signups up 12%'], next_check_in_minutes: 60 }),
    });
    assert.equal(await runRecurringTask(config, leadTask, { store, launch: leadTaskLaunch, stdout: sink(), stderr: sink() }), 0);
    const teamMsgs = store.listMessages('team', team.id, { conversationOnly: true });
    assert.ok(teamMsgs.some((m) => m.direction === 'out' && m.text === 'Signups up 12%' && m.author === 'Alice'));
  } finally {
    store.close();
  }
});
