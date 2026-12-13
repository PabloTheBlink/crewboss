import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';
import { openStore } from '../src/store.js';
import { schedulerPass } from '../src/scheduler.js';
import { makeWorkspace, sink } from './helpers.js';

const t0 = Date.parse('2026-12-08T00:00:00.000Z');
const iso = (min) => new Date(t0 + min * 60_000).toISOString();

function fixture(config = {}) {
  const ws = makeWorkspace(config);
  const db = openStore(ws.root);
  const team = db.createTeam({ name: 'Ops', lead: 'Alice', brief_at: null }, iso(0));
  const bob = db.createMember({ name: 'Bob', team_id: team.id, role: 'dev' }, iso(0));
  return { ...ws, config: loadConfig(ws.configPath), db, team, bob };
}

function round(f, status, startMin) {
  const id = f.db.startRun({ kind: 'member', name: 'Bob', memberId: f.bob.id, startedAt: iso(startMin) });
  f.db.finishRun(id, { status, endedAt: iso(startMin + 1) });
}

const dueNames = (f, min, base) => f.db.listDueMembers({ now: iso(min), errorBackoffMinutes: base }).map((m) => m.name);
const say = (f, min, origin = 'agent') => f.db.deliver('member', f.bob.id, { text: 'hi', author: 'x', origin, at: iso(min) });

test('error round: member not due on next scheduler pass despite unread messages', async () => {
  const f = fixture();
  say(f, 0);
  assert.deepEqual(dueNames(f, 1), ['Bob']);
  round(f, 'error', 1);
  assert.deepEqual(dueNames(f, 7), []);
  const calls = [];
  const spawn = (...a) => { calls.push(a); return { unref() {} }; };
  const clock = () => t0 + 7 * 60_000;
  assert.equal(await schedulerPass(f.config, { store: f.db, clock, spawn, stdout: sink() }), 0);
  assert.equal(calls.length, 0);
  f.db.close();
});

test('error backoff: due again after error_backoff_minutes', () => {
  const f = fixture();
  say(f, 0);
  round(f, 'skipped', 1);
  assert.deepEqual(dueNames(f, 31, 30), []);
  assert.deepEqual(dueNames(f, 32, 30), ['Bob']);
  f.db.close();
});

test('consecutive errors double the backoff up to 240 minutes', () => {
  const f = fixture();
  say(f, 0);
  round(f, 'error', 1);
  round(f, 'error', 40); // ended 41; backoff now 60
  assert.deepEqual(dueNames(f, 100, 30), []);
  assert.deepEqual(dueNames(f, 102, 30), ['Bob']);
  round(f, 'error', 110); round(f, 'error', 300); round(f, 'error', 600); // n = 5 -> capped at 240
  assert.deepEqual(dueNames(f, 601 + 239, 30), []);
  assert.deepEqual(dueNames(f, 601 + 241, 30), ['Bob']);
  f.db.close();
});

test('ok round resets the backoff', () => {
  const f = fixture();
  say(f, 0);
  round(f, 'error', 1);
  round(f, 'error', 40);
  round(f, 'ok', 200);
  round(f, 'error', 300); // first failure again: 30 minutes
  assert.deepEqual(dueNames(f, 330, 30), []);
  assert.deepEqual(dueNames(f, 332, 30), ['Bob']);
  f.db.close();
});

test('new user message after a failure wakes the owner once; agent messages do not', () => {
  const f = fixture();
  say(f, 0);
  round(f, 'error', 1);
  say(f, 5, 'agent');
  assert.deepEqual(dueNames(f, 6), []);
  say(f, 7, 'user');
  assert.deepEqual(dueNames(f, 8), ['Bob']);
  round(f, 'error', 8);
  assert.deepEqual(dueNames(f, 10), []);
  f.db.close();
});
