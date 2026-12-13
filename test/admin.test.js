import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { createApiClient, ApiError } from '../web/api.js';
import { parseHashRoute } from '../web/app.js';
import {
  GROUP_ORDER,
  NULL_SENTINEL,
  buildFieldModel,
  buildOperationRequest,
  buildUiModel,
  coerceFieldValue,
  coerceFormValues,
  deriveColumns,
  deriveRowStatus,
  describeOperationTarget,
  detailOpForList,
  formatCellValue,
  statusBadgeVariant,
} from '../web/schema.js';
import { createEventStreamClient } from '../web/stream.js';
import { canSaveConfig, parseConfigJson, saveConfigGuarded } from '../web/views/config.js';
import { shouldCollapseFilters } from '../web/views/generic.js';
import { createModPlanFlow } from '../web/views/mods.js';
import { loadConfig } from '../src/config.js';
import { buildRegistrySchema } from '../src/operations.js';
import { COOKIE_NAME, startServer, WEB_DIR } from '../src/server.js';
import { fakeHttpServer, makeWorkspace, seedOwner, sink, tmpDir } from './helpers.js';

async function startAdminFixture(t, { config = {}, host = '127.0.0.1', publicUrl = null, ...options } = {}) {
  const ws = makeWorkspace({ ...config, server: { host, port: 0, public_url: publicUrl } });
  const cfg = loadConfig(ws.configPath);
  const { token } = seedOwner(ws.root);
  const srv = await startServer(cfg, {
    createServer: fakeHttpServer,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
    ...options,
  });
  srv.token = token;
  t.after(() => srv.close());
  return { ...ws, config: cfg, srv };
}

function dispatch(srv, method, pathname, { headers = {}, auth = 'none', host = null, body } = {}) {
  const h = { Host: host ?? `127.0.0.1:${srv.port}`, ...headers };
  if (auth === 'bearer') h.Authorization = `Bearer ${srv.token}`;
  if (auth === 'cookie') h.Cookie = `${COOKIE_NAME}=${srv.token}`;
  return srv.server.dispatch(method, pathname, { headers: h, body });
}

// ---- schema.js model generation ---------------------------------------------------------

test('schema.js builds groups in fixed order and derives list, detail, item writes, and filters from live registry', () => {
  const model = buildUiModel(buildRegistrySchema());
  assert.deepEqual(model.groups.map((g) => g.id), GROUP_ORDER);

  const team = model.groupsById.get('team');
  assert.equal(team.primaryList.mcp, 'team_list');
  assert.equal(team.primaryDetail.mcp, 'team_show');
  assert.ok(team.itemWrites.some((op) => op.mcp === 'team_pause'));
  assert.ok(team.itemWrites.some((op) => op.mcp === 'team_remove' && op.destructive === true));
  assert.ok(team.collectionWrites.some((op) => op.mcp === 'team_add'));
  assert.equal(detailOpForList(team, team.primaryList).mcp, 'team_show');
  assert.equal(detailOpForList(team, model.operationsByMcp.get('team_messages')), null);

  const task = model.groupsById.get('task');
  assert.equal(task.primaryList.mcp, 'task_list');
  assert.equal(task.primaryDetail.mcp, 'task_show');
  assert.deepEqual(
    task.primaryList.filterFields.map((f) => f.name),
    ['recurring', 'project', 'status', 'member', 'due_before', 'done_since'],
  );

  const system = model.groupsById.get('system');
  assert.equal(detailOpForList(system, model.operationsByMcp.get('reports_list')).mcp, 'report_show');
  assert.equal(detailOpForList(system, model.operationsByMcp.get('personas_list')), null);
  assert.equal(detailOpForList(system, model.operationsByMcp.get('presence_list')), null);
  assert.equal(model.operationsByMcp.get('status').readOnly, true);
  assert.equal(model.operationsByMcp.get('status').destructive, false);
});

test('schema.js maps every JSON-schema field type, required flag, enum, nullable, and long-text heuristic', () => {
  const fields = {
    title: buildFieldModel('title', { type: 'string', description: 'Short title' }, { required: true }),
    notes: buildFieldModel('notes', { type: 'string', description: 'Long notes' }),
    body: buildFieldModel('body', { type: 'string' }),
    goal: buildFieldModel('goal', { type: ['string', 'null'] }),
    priority: buildFieldModel('priority', { type: 'string', enum: ['low', 'medium', 'high'] }),
    size: buildFieldModel('size', { type: ['string', 'null'], enum: ['small', 'medium', 'large', null] }),
    enabled: buildFieldModel('enabled', { type: 'boolean' }),
    limit: buildFieldModel('limit', { type: 'integer', minimum: 1, maximum: 500 }),
    ratio: buildFieldModel('ratio', { type: 'number' }),
    tags: buildFieldModel('tags', { type: 'array', items: { type: 'string' } }),
    config: buildFieldModel('config', { type: 'object' }, { required: true }),
  };

  assert.equal(fields.title.control, 'text');
  assert.equal(fields.title.required, true);
  assert.equal(fields.notes.control, 'textarea');
  assert.equal(fields.body.control, 'textarea');
  assert.equal(fields.goal.control, 'textarea');
  assert.equal(fields.goal.nullable, true);
  assert.equal(fields.priority.control, 'select');
  assert.deepEqual(fields.priority.options, ['low', 'medium', 'high']);
  assert.equal(fields.size.control, 'select');
  assert.equal(fields.size.nullable, true);
  assert.deepEqual(fields.size.options, ['small', 'medium', 'large']);
  assert.equal(fields.enabled.control, 'checkbox');
  assert.equal(fields.limit.control, 'number');
  assert.equal(fields.limit.step, '1');
  assert.equal(fields.ratio.control, 'number');
  assert.equal(fields.ratio.step, 'any');
  assert.equal(fields.tags.control, 'lines');
  assert.equal(fields.config.control, 'json');
  assert.equal(fields.config.required, true);
});

test('schema.js automatically includes a newly added operation and unknown group from a fake schema', () => {
  const fakeSchema = {
    groups: ['team', 'widget'],
    operations: [
      {
        name: 'team.list',
        mcp: 'team_list',
        group: 'team',
        view: 'list',
        description: 'List teams.',
        inputSchema: { type: 'object', properties: {}, required: [] },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        scheduleAfterWrite: false,
        http: { method: 'GET', path: '/api/teams' },
      },
      {
        name: 'team.archive',
        mcp: 'team_archive',
        group: 'team',
        view: null,
        description: 'Archive a team.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            labels: { type: 'array', items: { type: 'string' } },
          },
          required: ['id'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        scheduleAfterWrite: false,
        http: { method: 'POST', path: '/api/teams/:id/archive' },
      },
      {
        name: 'widget.list',
        mcp: 'widget_list',
        group: 'widget',
        view: 'list',
        description: 'List widgets.',
        inputSchema: {
          type: 'object',
          properties: { state: { type: 'string', enum: ['active', 'retired'] } },
          required: [],
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        scheduleAfterWrite: false,
        http: { method: 'GET', path: '/api/widgets' },
      },
      {
        name: 'widget.show',
        mcp: 'widget_show',
        group: 'widget',
        view: 'detail',
        description: 'Show a widget.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        scheduleAfterWrite: false,
        http: { method: 'GET', path: '/api/widgets/:id' },
      },
      {
        name: 'widget.purge',
        mcp: 'widget_purge',
        group: 'widget',
        view: null,
        description: 'Purge a widget.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            reason: { type: 'string' },
            metadata: { type: 'object' },
          },
          required: ['id'],
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        scheduleAfterWrite: false,
        http: { method: 'DELETE', path: '/api/widgets/:id' },
      },
    ],
  };

  const model = buildUiModel(fakeSchema);
  assert.deepEqual(model.groups.map((g) => g.id), ['team', 'widget']);

  const archive = model.operationsByMcp.get('team_archive');
  assert.ok(archive);
  assert.equal(archive.destructive, true);
  assert.equal(archive.fields.find((f) => f.name === 'labels').control, 'lines');

  const widget = model.groupsById.get('widget');
  assert.equal(widget.label, 'Widget');
  assert.equal(widget.primaryList.mcp, 'widget_list');
  assert.equal(widget.primaryList.filterFields[0].control, 'select');
  assert.equal(widget.primaryDetail.mcp, 'widget_show');
  assert.equal(detailOpForList(widget, widget.primaryList).mcp, 'widget_show');
  assert.equal(widget.itemWrites.length, 1);
  assert.equal(widget.itemWrites[0].mcp, 'widget_purge');
  assert.equal(widget.itemWrites[0].destructive, true);
  assert.equal(widget.itemWrites[0].fields.find((f) => f.name === 'metadata').control, 'json');
  assert.equal(describeOperationTarget(widget.itemWrites[0], { id: 'w-99' }), 'w-99');
});

test('schema.js derives columns with id/name/title/status first and truncates long cell values', () => {
  const rows = [
    { extra: 'x', status: 'open', notes: 'a'.repeat(120), title: 'Ship panel', id: 'abcd1234', meta: { name: 'Ops' } },
  ];
  const cols = deriveColumns(rows);
  assert.deepEqual(cols.slice(0, 3).map((c) => c.key), ['id', 'title', 'status']);

  const truncated = formatCellValue('a'.repeat(120), { maxLength: 20 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text.length, 20);
  assert.ok(truncated.text.endsWith('…'));
  assert.equal(truncated.full.length, 120);

  const nestedObj = formatCellValue({ id: 't1', name: 'Platform' });
  assert.equal(nestedObj.text, 'Platform');
});

// ---- Input coercion and request builder -------------------------------------------------

test('schema.js coerces form inputs per type and reports client coercion errors without duplicating server rules', () => {
  const fields = [
    buildFieldModel('title', { type: 'string' }, { required: true }),
    buildFieldModel('notes', { type: 'string' }),
    buildFieldModel('goal', { type: ['string', 'null'] }),
    buildFieldModel('count', { type: 'integer' }),
    buildFieldModel('weight', { type: 'number' }),
    buildFieldModel('flag', { type: 'boolean' }),
    buildFieldModel('tags', { type: 'array', items: { type: 'string' } }),
    buildFieldModel('config', { type: 'object' }),
    buildFieldModel('size', { type: ['string', 'null'], enum: ['small', 'large', null] }),
  ];

  const valid = coerceFormValues(fields, {
    title: 'Audit',
    notes: '',
    goal: null,
    count: '42',
    weight: '3.5',
    flag: 'true',
    tags: ' alpha \n\n beta \r\n gamma ',
    config: '{"tiers":{}}',
    size: NULL_SENTINEL,
  });

  assert.deepEqual(valid.errors, {});
  assert.deepEqual(valid.values, {
    title: 'Audit',
    goal: null,
    count: 42,
    weight: 3.5,
    flag: true,
    tags: ['alpha', 'beta', 'gamma'],
    config: { tiers: {} },
    size: null,
  });

  // Coercion errors on unparseable integer, number, and JSON object.
  const invalid = coerceFormValues(fields, {
    title: 'Audit',
    count: '3.14',
    weight: 'not-a-number',
    config: '{broken',
  });
  assert.match(invalid.errors.count, /integer/i);
  assert.match(invalid.errors.weight, /number/i);
  assert.match(invalid.errors.config, /invalid JSON/i);

  // Non-object JSON is rejected for object fields.
  const arrayForObj = coerceFieldValue(buildFieldModel('config', { type: 'object' }), '[1,2]');
  assert.match(arrayForObj.error, /JSON object/);

  // Optional unchecked boolean omitted when raw is undefined; included when explicitly false.
  const boolField = buildFieldModel('dry_run', { type: 'boolean' });
  assert.equal(coerceFieldValue(boolField, undefined).include, false);
  assert.deepEqual(coerceFieldValue(boolField, false), { include: true, value: false, error: null });
});

test('schema.js builds GET query URLs and non-GET JSON bodies with path parameter substitution', () => {
  const model = buildUiModel(buildRegistrySchema());
  const listReq = buildOperationRequest(model.operationsByMcp.get('task_list'), {
    recurring: true,
    status: 'open',
  });
  assert.equal(listReq.method, 'GET');
  assert.equal(listReq.url, '/api/tasks?recurring=true&status=open');
  assert.equal(listReq.body, undefined);

  const patchReq = buildOperationRequest(model.operationsByMcp.get('team_update'), {
    id: 'team 1',
    goal: null,
    name: 'Platform',
  });
  assert.equal(patchReq.method, 'PATCH');
  assert.equal(patchReq.url, '/api/teams/team%201');
  assert.deepEqual(patchReq.body, { goal: null, name: 'Platform' });

  const delReq = buildOperationRequest(model.operationsByMcp.get('mod_remove'), {
    name: 'demo',
    confirm: true,
  });
  assert.equal(delReq.method, 'DELETE');
  assert.equal(delReq.url, '/api/mods/demo');
  assert.deepEqual(delReq.body, { confirm: true });
});

// ---- SSE client reconnect logic ---------------------------------------------------------

test('stream.js manages a single EventSource, tracks Last-Event-ID, routes events, and reconnects with backoff', () => {
  const created = [];
  const timers = [];
  let nextTimerId = 1;

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING
      this.closed = false;
      this.listeners = new Map();
      created.push(this);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }

    close() {
      this.closed = true;
      this.readyState = 2;
    }
  }

  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++;
    timers.push({ id, fn, delay, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const item = timers.find((t) => t.id === id);
    if (item) item.cleared = true;
  };

  const client = createEventStreamClient({
    url: '/api/stream',
    EventSourceImpl: FakeEventSource,
    setTimeoutImpl: fakeSetTimeout,
    clearTimeoutImpl: fakeClearTimeout,
    baseRetryMs: 500,
    maxRetryMs: 4000,
  });

  const states = [];
  const messages = [];
  const runs = [];
  client.onStatus((s) => states.push(s));
  const unsubMsg = client.subscribe('message', (data, meta) => messages.push({ data, meta }));
  client.subscribe('run', (data) => runs.push(data));

  client.connect();
  client.connect(); // Idempotent: keeps single EventSource.
  assert.equal(created.length, 1);
  assert.equal(created[0].url, '/api/stream');

  created[0].readyState = 1; // OPEN
  created[0].emit('open');
  assert.equal(client.state, 'open');

  created[0].emit('message', { lastEventId: '10:0:0:0', data: JSON.stringify({ id: 10, text: 'hello' }) });
  created[0].emit('run', { lastEventId: '10:3:0:0', data: JSON.stringify({ id: 3, phase: 'started' }) });
  assert.equal(client.lastEventId, '10:3:0:0');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].data.text, 'hello');
  assert.equal(runs.length, 1);

  unsubMsg();
  created[0].emit('message', { lastEventId: '11:3:0:0', data: JSON.stringify({ id: 11, text: 'ignored' }) });
  assert.equal(messages.length, 1);

  // Native browser reconnect (readyState === CONNECTING): no duplicate EventSource created.
  created[0].readyState = 0;
  created[0].emit('error');
  assert.equal(client.state, 'reconnecting');
  assert.equal(created.length, 1);
  assert.equal(timers.length, 0);

  created[0].readyState = 1;
  created[0].emit('open');
  assert.equal(client.state, 'open');

  // Hard close (readyState === CLOSED): schedules exponential backoff reconnects.
  created[0].readyState = 2;
  created[0].emit('error');
  assert.equal(created[0].closed, true);
  assert.equal(client.state, 'reconnecting');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 500);

  // Fire first reconnect timer; fail again to verify backoff doubles.
  timers[0].fn();
  assert.equal(created.length, 2);
  created[1].readyState = 2;
  created[1].emit('error');
  assert.equal(timers.length, 2);
  assert.equal(timers[1].delay, 1000);

  // Second reconnect succeeds and resets backoff attempt.
  timers[1].fn();
  assert.equal(created.length, 3);
  created[2].readyState = 1;
  created[2].emit('open');
  assert.equal(client.state, 'open');
  assert.equal(client.retryAttempt, 0);

  // Close cancels pending reconnect timer and closes active source.
  created[2].readyState = 2;
  created[2].emit('error');
  assert.equal(timers.length, 3);
  assert.equal(timers[2].delay, 500);
  client.close();
  assert.equal(timers[2].cleared, true);
  assert.equal(client.state, 'closed');
  assert.ok(states.includes('reconnecting'));
});

// ---- Config editor parse guard ----------------------------------------------------------

test('config editor parse guard rejects invalid or non-object JSON and never invokes save', async () => {
  let saveCalls = 0;
  const saveFn = async (cfg) => {
    saveCalls += 1;
    return { raw: cfg, resolved: { path: '/tmp/crewboss.json' } };
  };

  for (const bad of ['', '   ', '{broken', '[]', '"text"', '42', 'null']) {
    assert.equal(canSaveConfig(bad), false, `should block: ${bad}`);
    assert.equal(parseConfigJson(bad).ok, false);
    const res = await saveConfigGuarded(bad, saveFn);
    assert.equal(res.saved, false);
    assert.ok(res.error);
  }
  assert.equal(saveCalls, 0);

  const ok = await saveConfigGuarded('{"tiers":{"small":[]}}', saveFn);
  assert.equal(ok.saved, true);
  assert.equal(saveCalls, 1);
  assert.deepEqual(ok.result.raw, { tiers: { small: [] } });

  // Server validation errors are returned verbatim.
  const serverReject = await saveConfigGuarded('{"unknown":1}', async () => {
    throw new ApiError(400, 'unknown config key: unknown');
  });
  assert.equal(serverReject.saved, false);
  assert.equal(serverReject.error, 'unknown config key: unknown');
});

// ---- Mod plan/apply flow logic ----------------------------------------------------------

test('mod plan/apply flow plans with confirm:false and only applies after explicit apply() with confirm:true', async () => {
  const calls = [];
  const flow = createModPlanFlow(async (mcp, params) => {
    calls.push({ mcp, params });
    if (mcp === 'mod_add') {
      return params.confirm
        ? { status: 'installed', name: 'demo', commit: 'a'.repeat(40) }
        : { status: 'plan', review: { name: 'demo', source: params.source, commit: 'a'.repeat(40) } };
    }
    if (mcp === 'mod_update') {
      if (params.name === 'up-to-date') return { status: 'current', name: 'up-to-date', commit: 'b'.repeat(40) };
      return params.confirm
        ? { status: 'updated', name: params.name, to: 'c'.repeat(40) }
        : { status: 'plan', review: { name: params.name, from: 'b'.repeat(40), to: 'c'.repeat(40) } };
    }
    if (mcp === 'mod_remove') {
      return params.confirm
        ? { status: 'removed', name: params.name }
        : { status: 'plan', name: params.name, installed: true };
    }
    throw new Error(`unexpected op: ${mcp}`);
  });

  // Applying without a pending plan fails.
  await assert.rejects(() => flow.apply(), /no pending mod plan/);

  // Add flow: plan -> apply.
  const addPlan = await flow.planAdd({ source: 'github:org/demo', ref: 'main' });
  assert.equal(addPlan.phase, 'plan');
  assert.deepEqual(calls.at(-1), { mcp: 'mod_add', params: { source: 'github:org/demo', ref: 'main', confirm: false } });
  const addApplied = await flow.apply();
  assert.equal(addApplied.phase, 'applied');
  assert.equal(addApplied.result.status, 'installed');
  assert.deepEqual(calls.at(-1), { mcp: 'mod_add', params: { source: 'github:org/demo', ref: 'main', confirm: true } });
  assert.equal(flow.getPending(), null);

  // Update when already current does not leave a pending plan.
  const current = await flow.planUpdate({ name: 'up-to-date' });
  assert.equal(current.phase, 'current');
  assert.equal(flow.getPending(), null);

  // Update plan -> cancel clears pending plan.
  const updPlan = await flow.planUpdate({ name: 'demo', ref: 'v2' });
  assert.equal(updPlan.phase, 'plan');
  flow.cancel();
  assert.equal(flow.getPending(), null);
  await assert.rejects(() => flow.apply(), /no pending mod plan/);

  // Remove plan -> apply resends confirm:true.
  const rmPlan = await flow.planRemove({ name: 'demo' });
  assert.equal(rmPlan.phase, 'plan');
  assert.deepEqual(calls.at(-1), { mcp: 'mod_remove', params: { name: 'demo', confirm: false } });
  const rmApplied = await flow.apply();
  assert.equal(rmApplied.result.status, 'removed');
  assert.deepEqual(calls.at(-1), { mcp: 'mod_remove', params: { name: 'demo', confirm: true } });
});

// ---- Pure helpers: derived status, filter disclosure, hash routing, API client ----------

test('deriveRowStatus and deriveColumns derive paused/active status generically from paused_at', () => {
  // Team with paused_at set shows "paused" even if it had a prior summary status or null status.
  assert.equal(deriveRowStatus({ id: 't1', status: null, paused_at: '2026-12-13T10:00:00Z' }), 'paused');
  assert.equal(deriveRowStatus({ id: 't1', status: 'All good', paused_at: '2026-12-13T10:00:00Z' }), 'paused');
  // Active team with null status shows "active"; with a summary status keeps the summary.
  assert.equal(deriveRowStatus({ id: 't1', status: null, paused_at: null }), 'active');
  assert.equal(deriveRowStatus({ id: 't1', status: 'All good', paused_at: null }), 'All good');
  // Member object with paused_at and no status field gets "paused" / "active" and a derived Status column.
  assert.equal(deriveRowStatus({ id: 'm1', name: 'Bob', paused_at: null }), 'active');
  assert.equal(deriveRowStatus({ id: 'm1', name: 'Bob', paused_at: '2026-12-13T10:00:00Z' }), 'paused');
  const memberCols = deriveColumns([{ id: 'm1', name: 'Bob', paused_at: null }]);
  assert.ok(memberCols.some((c) => c.key === 'status'));
  // Objects without paused_at keep their own status unchanged.
  assert.equal(deriveRowStatus({ id: 'k1', status: 'open' }), 'open');
  assert.equal(statusBadgeVariant('paused'), 'paused');
  assert.equal(statusBadgeVariant('active'), 'active');
  assert.equal(statusBadgeVariant('All checks green'), 'neutral');
});

test('shouldCollapseFilters collapses optional filters on narrow screens and keeps required or desktop filters open', () => {
  assert.equal(shouldCollapseFilters({ narrow: true, hasRequiredFields: false }), true);
  assert.equal(shouldCollapseFilters({ narrow: true, hasRequiredFields: true }), false);
  assert.equal(shouldCollapseFilters({ narrow: false, hasRequiredFields: false }), false);
  assert.equal(shouldCollapseFilters({ narrow: false, hasRequiredFields: true }), false);
});

test('hash routes parse overview, conversation threads, mod UIs, runs, groups, and detail views cleanly', () => {
  assert.deepEqual(parseHashRoute('#/'), { kind: 'overview' });
  assert.deepEqual(parseHashRoute('#/chat'), { kind: 'chat', threadId: null });
  assert.deepEqual(parseHashRoute('#/chat/t/team%3Aabc12345'), { kind: 'chat', threadId: 'team:abc12345' });
  assert.deepEqual(parseHashRoute('#/chat/t/session%3Auds%3A%2Ftmp%2Fsock'), { kind: 'chat', threadId: 'session:uds:/tmp/sock' });
  assert.deepEqual(parseHashRoute('#/mods/office'), { kind: 'mod-ui', modName: 'office' });
  assert.deepEqual(parseHashRoute('#/run/42'), { kind: 'run', runId: '42' });
  assert.deepEqual(parseHashRoute('#/group/task/detail/deadbeef?op=task_show'), {
    kind: 'detail',
    groupId: 'task',
    itemId: 'deadbeef',
    opMcp: 'task_show',
  });
});

test('api.js surfaces 401 auth errors and sends JSON bodies on writes', async () => {
  const authErrors = [];
  const seen = [];
  const api = createApiClient({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url === '/api/schema') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'missing or invalid token' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    },
    onAuthError: (err) => authErrors.push(err),
  });

  await assert.rejects(() => api.getSchema(), (err) => err instanceof ApiError && err.status === 401 && err.isAuthError);
  assert.equal(authErrors.length, 1);

  api.setBearerToken('secret-1');
  const res = await api.request('POST', '/api/memory', { text: 'note' });
  assert.deepEqual(res, { ok: true });
  assert.equal(seen[1].init.headers.Authorization, 'Bearer secret-1');
  assert.equal(seen[1].init.headers['Content-Type'], 'application/json');
  assert.equal(seen[1].init.body, '{"text":"note"}');
});

test('web static files obey strict self-only CSP with no inline scripts, inline styles, or external assets', () => {
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  assert.ok(!/<style[\s>]/i.test(html), 'no inline <style>');
  assert.ok(!/\sstyle=/i.test(html), 'no inline style attribute');
  assert.ok(!/\son[a-z]+=/i.test(html), 'no inline event handlers');
  assert.ok(!/https?:\/\//i.test(html), 'no external URLs or CDNs');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /type="module"/);
  assert.equal(scripts[0][2].trim(), '');
});

// ---- Server tests for integrated panel at / and mod UIs at /mods/<mod>/ -----------------

test('server serves the integrated panel at / with SAMEORIGIN framing headers and removes /admin', async (t) => {
  const { srv } = await startAdminFixture(t);

  const index = await dispatch(srv, 'GET', '/');
  assert.equal(index.status, 200);
  assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(index.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
  assert.equal(index.headers['x-content-type-options'], 'nosniff');
  assert.equal(index.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(index.headers['referrer-policy'], 'no-referrer');
  assert.match(index.text, /<script type="module" src="\.\/app\.js"><\/script>/);

  const head = await dispatch(srv, 'HEAD', '/');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');

  const js = await dispatch(srv, 'GET', '/app.js');
  assert.equal(js.status, 200);
  assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');

  const viewJs = await dispatch(srv, 'GET', '/views/overview.js');
  assert.equal(viewJs.status, 200);
  assert.equal(viewJs.headers['content-type'], 'text/javascript; charset=utf-8');

  const css = await dispatch(srv, 'GET', '/styles.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');

  // /admin and /admin/ are removed (no redirect, no alias).
  assert.equal((await dispatch(srv, 'GET', '/admin')).status, 404);
  assert.equal((await dispatch(srv, 'GET', '/admin/')).status, 404);
  assert.equal((await dispatch(srv, 'GET', '/admin/app.js')).status, 404);

  // Non-GET/HEAD on / is rejected with 405.
  assert.equal((await dispatch(srv, 'POST', '/', { headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
});

test('server mounts active mod UIs at /mods/<mod>/ with safe static serving, config_get exposure, and auth', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: null } });
  const modDir = path.join(ws.root, '.crewboss', 'mods', 'office');
  fs.mkdirSync(path.join(modDir, 'dist', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'dist', 'index.html'), '<h1>Office</h1><script src="./assets/app.js"></script>');
  fs.writeFileSync(path.join(modDir, 'dist', 'assets', 'app.js'), 'export const office = 1;');
  fs.writeFileSync(path.join(modDir, 'dist', '.hidden.txt'), 'nope');
  fs.writeFileSync(path.join(modDir, 'dist', 'blob.bin'), 'bin');
  const outside = tmpDir();
  fs.writeFileSync(path.join(outside, 'escape.txt'), 'escape');
  fs.symlinkSync(path.join(outside, 'escape.txt'), path.join(modDir, 'dist', 'linked.txt'));
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({
    name: 'office',
    description: '3D workspace',
    ui: 'dist',
  }));

  // Second installed mod with ui NOT enabled in crewboss.json.
  const inactiveDir = path.join(ws.root, '.crewboss', 'mods', 'dormant');
  fs.mkdirSync(path.join(inactiveDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(inactiveDir, 'web', 'index.html'), '<h1>Hidden</h1>');
  fs.writeFileSync(path.join(inactiveDir, 'crewboss-mod.json'), JSON.stringify({ name: 'dormant', ui: 'web' }));

  const raw = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  fs.writeFileSync(ws.configPath, JSON.stringify({
    ...raw,
    mods: { office: { ui: true }, dormant: {} },
  }));

  const { token } = seedOwner(ws.root);
  const srv = await startServer(loadConfig(ws.configPath), {
    createServer: fakeHttpServer,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  srv.token = token;
  t.after(() => srv.close());

  // Unauthenticated access to /api/config and /mods/office/ is refused on loopback too.
  assert.equal((await dispatch(srv, 'GET', '/api/config', { auth: 'none' })).status, 401);
  assert.equal((await dispatch(srv, 'GET', '/mods/office/', { auth: 'none' })).status, 401);

  // Exposed through registry config_get resolved.uis.
  const cfgRes = await dispatch(srv, 'GET', '/api/config', { auth: 'bearer' });
  assert.equal(cfgRes.status, 200);
  assert.deepEqual(cfgRes.json.resolved.uis, [{
    mod: 'office',
    name: 'office',
    description: '3D workspace',
    path: '/mods/office/',
  }]);

  // /mods/office redirects to /mods/office/ so relative URLs resolve inside the mod folder.
  const redir = await dispatch(srv, 'GET', '/mods/office', { auth: 'bearer' });
  assert.equal(redir.status, 301);
  assert.equal(redir.headers.location, '/mods/office/');
  assert.equal((await dispatch(srv, 'POST', '/mods/office', { auth: 'bearer' })).status, 405);

  // Serves index and relative assets with SAMEORIGIN framing headers.
  const modIndex = await dispatch(srv, 'GET', '/mods/office/', { auth: 'bearer' });
  assert.equal(modIndex.status, 200);
  assert.equal(modIndex.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(modIndex.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(modIndex.headers['content-security-policy'], "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
  assert.match(modIndex.text, /Office/);

  const asset = await dispatch(srv, 'GET', '/mods/office/assets/app.js', { auth: 'bearer' });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(asset.text, 'export const office = 1;');

  // Inactive or unknown mods return 404.
  assert.equal((await dispatch(srv, 'GET', '/mods/dormant/', { auth: 'bearer' })).status, 404);
  assert.equal((await dispatch(srv, 'GET', '/mods/missing/', { auth: 'bearer' })).status, 404);

  // Path traversal, dotfiles, unknown extensions, and escaping symlinks are blocked.
  for (const bad of [
    '/mods/office/../crewboss-mod.json',
    '/mods/office/%2e%2e/crewboss-mod.json',
    '/mods/office/.hidden.txt',
    '/mods/office/blob.bin',
    '/mods/office/linked.txt',
  ]) {
    assert.equal((await dispatch(srv, 'GET', bad, { auth: 'bearer' })).status, 404, bad);
  }
});

test('server rejects path traversal, dotfiles, unknown extensions, directories, and escaping symlinks under /', async (t) => {
  const fakeWeb = tmpDir();
  fs.writeFileSync(path.join(fakeWeb, 'index.html'), '<h1>Panel</h1>');
  fs.writeFileSync(path.join(fakeWeb, '.secret.txt'), 'secret');
  fs.writeFileSync(path.join(fakeWeb, 'blob.bin'), 'bin');
  fs.mkdirSync(path.join(fakeWeb, 'views'));
  const outside = tmpDir();
  fs.writeFileSync(path.join(outside, 'escape.txt'), 'nope');
  fs.symlinkSync(path.join(outside, 'escape.txt'), path.join(fakeWeb, 'linked.txt'));
  fs.symlinkSync(outside, path.join(fakeWeb, 'linked-dir'));

  const { srv } = await startAdminFixture(t, { webDir: fakeWeb });

  for (const badPath of [
    '/../package.json',
    '/%2e%2e/package.json',
    '/views/%2e%2e/%2e%2e/package.json',
    '/..%5cpackage.json',
    '/.secret.txt',
    '/blob.bin',
    '/views',
    '/views/',
    '/linked.txt',
    '/linked-dir/escape.txt',
  ]) {
    const res = await dispatch(srv, 'GET', badPath);
    assert.equal(res.status, 404, `expected 404 for ${badPath}`);
  }
});

test('server enforces token auth, Host, and Origin on / and /mods/<mod>/ when a token is required', async (t) => {
  const ws = makeWorkspace({ server: { host: '127.0.0.1', port: 0, public_url: 'https://panel.example.test' } });
  const modDir = path.join(ws.root, '.crewboss', 'mods', 'office');
  fs.mkdirSync(path.join(modDir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(modDir, 'web', 'index.html'), '<h1>Office</h1>');
  fs.writeFileSync(path.join(modDir, 'crewboss-mod.json'), JSON.stringify({ name: 'office', ui: 'web' }));
  const raw = JSON.parse(fs.readFileSync(ws.configPath, 'utf8'));
  fs.writeFileSync(ws.configPath, JSON.stringify({ ...raw, mods: { office: { ui: true } } }));

  const { token } = seedOwner(ws.root);
  const srv = await startServer(loadConfig(ws.configPath), {
    createServer: fakeHttpServer,
    stderr: sink(),
    schedulerOptions: { pass: async () => 0 },
  });
  srv.token = token;
  t.after(() => srv.close());
  const host = 'panel.example.test';

  // Static login assets under / load without auth so the login screen renders; /mods and /api require auth.
  assert.equal((await dispatch(srv, 'GET', '/', { host, auth: 'none' })).status, 200);
  assert.equal((await dispatch(srv, 'GET', '/app.js', { host, auth: 'none' })).status, 200);
  for (const p of ['/mods/office', '/mods/office/', '/api/schema', '/api/whoami']) {
    const res = await dispatch(srv, 'GET', p, { host, auth: 'none' });
    assert.equal(res.status, 401, p);
  }

  // Wrong Host and foreign Origin are rejected with 403.
  assert.equal((await dispatch(srv, 'GET', '/', { host: 'evil.example.test', auth: 'bearer' })).status, 403);
  assert.equal((await dispatch(srv, 'GET', '/', { host, auth: 'bearer', headers: { Origin: 'https://evil.example.test' } })).status, 403);

  // Per-user token query parameter on / sets HttpOnly SameSite=Strict Secure cookie and redirects to /.
  const signIn = await dispatch(srv, 'GET', `/?token=${encodeURIComponent(token)}`, { host, auth: 'none' });
  assert.equal(signIn.status, 303);
  assert.equal(signIn.headers.location, '/');
  assert.match(signIn.headers['set-cookie'][0], new RegExp(`^${COOKIE_NAME}=${encodeURIComponent(token)}; `));
  assert.match(signIn.headers['set-cookie'][0], /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure$/);

  // Wrong token query parameter is rejected with 401.
  assert.equal((await dispatch(srv, 'GET', '/?token=wrong', { host, auth: 'none' })).status, 401);

  // Authenticated requests via cookie or Bearer succeed for both / and /mods/office/.
  assert.equal((await dispatch(srv, 'GET', '/', { host, auth: 'cookie' })).status, 200);
  assert.equal((await dispatch(srv, 'GET', '/app.js', { host, auth: 'bearer' })).status, 200);
  assert.equal((await dispatch(srv, 'GET', '/mods/office/', { host, auth: 'cookie' })).status, 200);
});
