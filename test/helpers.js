/** Shared fixtures for the test suite. Never spawns real CLIs. */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { after } from 'node:test';

import { main } from '../src/cli.js';
import { openStore } from '../src/store.js';

// Never let tests inherit a real workspace config or run ID from an enclosing crewboss agent.
delete process.env.CREWBOSS_CONFIG;
delete process.env.CREWBOSS_RUN_ID;

/** Shallow copy of `base` without inherited CREWBOSS_CONFIG or CREWBOSS_RUN_ID. */
export function cleanTestEnv(base = process.env) {
  const env = { ...base };
  delete env.CREWBOSS_CONFIG;
  delete env.CREWBOSS_RUN_ID;
  return env;
}

/** Run the CLI without inheriting CREWBOSS_CONFIG or CREWBOSS_RUN_ID from the test process. */
export function runCli(argv, { env = cleanTestEnv(), ...opts } = {}) {
  return main(argv, { env, ...opts });
}

export const TIERS = {
  small: [{ tool: 'claude', model: 'haiku' }],
  medium: [{ tool: 'claude', model: 'sonnet' }, { tool: 'claude', model: 'opus', effort: 'high' }],
  large: [{ tool: 'claude', model: 'opus', paid: true }],
};

/** Tiers like the reference implementation, mixing every CLI. */
export const MIXED_TIERS = {
  small: [
    { tool: 'opencode', model: 'opencode-go/beam-free', paid: false },
    { tool: 'agy', model: 'flash-low', paid: false },
    { tool: 'codex', model: 'gpt-luna', effort: 'medium', paid: false },
  ],
  medium: [
    { tool: 'agy', model: 'flash-high', paid: false },
    { tool: 'codex', model: 'gpt-luna', effort: 'medium', paid: false },
    { tool: 'opencode', model: 'opencode-go/beam-free', paid: false },
  ],
  large: [
    { tool: 'codex', model: 'gpt-sol', effort: 'high', paid: false },
    { tool: 'agy', model: 'flash-high', paid: false },
    { tool: 'claude', model: 'opus', paid: true },
  ],
};

export const DEV_PERSONA = [
  '---',
  'name: dev',
  'size: medium',
  'skills:',
  '  - dummy',
  'dir: .',
  '---',
  'Executing dev soul.',
  '',
].join('\n');

export const DUMMY_SKILL = [
  '---',
  'name: dummy',
  'description: Use for sample verification tasks in test fixtures.',
  '---',
  '# Dummy Skill',
  'Instructions here.',
  '',
].join('\n');

export function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-test-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A workspace root with crewboss.json, a persona "dev" and its skill folder "dummy". */
export function makeWorkspace(config = {}) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills/dummy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills/dummy/SKILL.md'), DUMMY_SKILL, 'utf8');
  fs.writeFileSync(path.join(root, 'agents/dev.md'), DEV_PERSONA, 'utf8');
  const configPath = path.join(root, 'crewboss.json');
  fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, ...config }), 'utf8');
  return { root, configPath };
}

/** Collects writes like a stream. */
export function sink() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)), text: () => chunks.join('') };
}

/** Create an owner user in the store (or workspace root) and return `{ user, token }`. */
export function seedOwner(storeOrRoot, name = 'owner') {
  if (typeof storeOrRoot === 'string') {
    const db = openStore(storeOrRoot);
    try {
      const created = db.createUser({ name, role: 'owner' });
      return { user: created, token: created.token };
    } finally {
      db.close();
    }
  }
  const created = storeOrRoot.createUser({ name, role: 'owner' });
  return { user: created, token: created.token };
}

/** In-memory replacement for http.createServer; no socket is opened. */
export function fakeHttpServer(handler) {
  const server = new EventEmitter();
  let host = '127.0.0.1';
  let port = 49152;
  server.listen = (requestedPort, requestedHost, callback) => {
    host = requestedHost;
    port = requestedPort || 49152;
    queueMicrotask(callback);
    return server;
  };
  server.address = () => ({ address: host, port });
  server.close = (callback) => queueMicrotask(callback);
  server.closeAllConnections = () => {};
  server.dispatch = (method, url, { headers = {}, body, remoteAddress = '127.0.0.1' } = {}) => new Promise((resolve) => {
    const literal = host.includes(':') ? `[${host}]` : host;
    const normalized = Object.fromEntries(Object.entries({ Host: `${literal}:${port}`, ...headers })
      .map(([key, value]) => [key.toLowerCase(), value]));
    const req = Readable.from(body === undefined ? [] : [Buffer.from(String(body))]);
    Object.assign(req, { method, url, headers: normalized, socket: { remoteAddress } });
    const res = {
      headersSent: false,
      writeHead(status, responseHeaders) {
        this.statusCode = status;
        this.headers = Object.fromEntries(Object.entries(responseHeaders).map(([key, value]) =>
          [key.toLowerCase(), key.toLowerCase() === 'set-cookie' ? [value] : value]));
        this.headersSent = true;
      },
      end(value = '') {
        const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
        let json = null;
        try { json = JSON.parse(text); } catch { /* Response is plain text. */ }
        resolve({ status: this.statusCode, headers: this.headers, text, json });
      },
      destroy() { resolve({ status: 500, headers: {}, text: '', json: null }); },
    };
    handler(req, res);
  });
  server.openStream = (method, url, { headers = {}, remoteAddress = '127.0.0.1' } = {}) => new Promise((resolve) => {
    const literal = host.includes(':') ? `[${host}]` : host;
    const normalized = Object.fromEntries(Object.entries({ Host: `${literal}:${port}`, ...headers })
      .map(([key, value]) => [key.toLowerCase(), value]));
    const req = new EventEmitter();
    Object.assign(req, { method, url, headers: normalized, socket: { remoteAddress } });
    const chunks = [];
    const res = new EventEmitter();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({
        status: res.statusCode,
        headers: res.headers,
        headersFlushed: res.headersFlushed,
        chunks,
        text: () => chunks.join(''),
        close: () => {
          req.emit('aborted');
          req.emit('close');
          res.emit('close');
        },
      });
    };
    Object.assign(res, {
      headersSent: false,
      headersFlushed: false,
      ended: false,
      writeHead(status, responseHeaders) {
        this.statusCode = status;
        this.headers = Object.fromEntries(Object.entries(responseHeaders).map(([key, value]) =>
          [key.toLowerCase(), key.toLowerCase() === 'set-cookie' ? [value] : value]));
        this.headersSent = true;
        if (status === 200 && String(this.headers['content-type'] ?? '').includes('text/event-stream')) {
          queueMicrotask(finish);
        }
      },
      flushHeaders() {
        this.headersFlushed = true;
      },
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        return true;
      },
      end(value = '') {
        if (value) this.write(value);
        this.ended = true;
        this.emit('close');
        finish();
      },
      destroy() {
        this.ended = true;
        this.emit('close');
        finish();
      },
    });
    handler(req, res);
  });
  return server;
}

/**
 * Fake child_process.spawn: records calls, writes `stdout`/`stderr` to the fds
 * given in stdio and closes with `code`. With `hang`, it never closes on its own.
 */
export function fakeSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 4242;
    const [, out, err] = opts.stdio ?? [];
    if (out === 'pipe') child.stdout = new PassThrough();
    if (err === 'pipe') child.stderr = new PassThrough();
    children.push(child);
    if (!hang) {
      setImmediate(() => {
        if (out === 'pipe') {
          if (stdout) child.stdout.write(stdout);
          child.stdout.end();
        } else if (stdout && typeof out === 'number') {
          fs.writeSync(out, stdout);
        }
        if (err === 'pipe') {
          if (stderr) child.stderr.write(stderr);
          child.stderr.end();
        } else if (stderr && typeof err === 'number') {
          fs.writeSync(err, stderr);
        }
        child.emit('close', code, null);
      });
    }
    return child;
  };
  spawn.calls = calls;
  spawn.children = children;
  return spawn;
}

/** Fake runners.launch for agent tests. */
export function fakeLaunch({
  returncode = 0, answer = 'Done.', error = null, duration = 1,
  sessionId = null, usage = null, costUsd = null, actualModel = null,
} = {}) {
  const calls = [];
  const launch = async (candidate, prompt, runDir, workDir, opts) => {
    calls.push({ candidate, prompt, runDir, workDir, opts });
    if (error) throw error;
    if (sessionId) opts?.onSessionId?.(sessionId);
    fs.writeFileSync(path.join(runDir, 'answer.md'), answer, 'utf8');
    fs.writeFileSync(path.join(runDir, 'agent.log'), answer, 'utf8');
    return { returncode, duration, sessionId: sessionId ?? opts?.session?.id ?? null, usage, costUsd, actualModel };
  };
  launch.calls = calls;
  return launch;
}

/** A config recurring task with a fixed tool, like the reference fixture. */
export const RECURRING_TASK = {
  name: 'audit',
  member: 'Ops',
  enabled: true,
  schedule: 'hourly',
  tool: 'claude',
  model: 'sonnet',
  prompt: 'agents/tasks/a.md',
  timeout_minutes: 15,
  project: 'project-20',
};

/** Workspace with agents/tasks/a.md and the given recurring tasks in crewboss.json. */
export function makeTaskWorkspace(tasks = [RECURRING_TASK], config = {}) {
  const ws = makeWorkspace({ tasks, ...config });
  fs.mkdirSync(path.join(ws.root, 'agents/tasks'), { recursive: true });
  fs.writeFileSync(path.join(ws.root, 'agents/tasks/a.md'), 'Audit', 'utf8');
  return ws;
}

/** An agent answer: markdown plus a fenced JSON report. */
export function answerWith(report, markdown = 'Report') {
  return `${markdown}\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``;
}

/** In-memory sync extension that records every push/pull call. */
export function fakeSyncExtension({
  projects = [], changesResult = null, reportRef = null, fail = null,
} = {}) {
  const calls = [];
  let seq = 0;
  const maybeFail = (op) => {
    if (typeof fail === 'function') fail(op);
    else if (fail) throw new Error(typeof fail === 'string' ? fail : `sync ${op} failed`);
  };
  return {
    calls,
    reports: () => calls.filter(([op]) => op === 'publish_report').map(([, args]) => args),
    upserts: () => calls.filter(([op]) => op === 'upsert_task').map(([, args]) => args),
    comments: () => calls.filter(([op]) => op === 'comment_task').map(([, args]) => args),
    async upsertTask(args) {
      calls.push(['upsert_task', args]);
      maybeFail('upsert_task');
      return { ref: args.ref ?? `ext-${++seq}` };
    },
    async commentTask(args) {
      calls.push(['comment_task', args]);
      maybeFail('comment_task');
      return null;
    },
    async publishReport(args) {
      calls.push(['publish_report', args]);
      maybeFail('publish_report');
      return typeof reportRef === 'function' ? reportRef(args) : reportRef;
    },
    async changes(args) {
      calls.push(['changes', args]);
      maybeFail('changes');
      if (changesResult === null) return { tasks: [], cursor: args.since ?? null };
      return typeof changesResult === 'function' ? changesResult(args) : changesResult;
    },
    async listProjects() {
      calls.push(['list_projects', {}]);
      maybeFail('list_projects');
      return projects;
    },
  };
}

export function onlyRunDir(base) {
  const entries = fs.readdirSync(base);
  if (entries.length !== 1) throw new Error(`expected one run dir in ${base}, got ${entries}`);
  return path.join(base, entries[0]);
}

/**
 * Fake spawn for plugins: records the JSON written to stdin and answers with
 * `respond(input)` -> {stdout, stderr, code}; with `hang` it never exits.
 */
export function pluginSpawn(respond, { hang = false } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 7070;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const call = { cmd, args, opts, child, input: '' };
    calls.push(call);
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (chunk) => { call.input += chunk; });
    child.stdin.on('end', () => {
      if (hang) return;
      const { stdout = '', stderr = '', code = 0 } = respond(JSON.parse(call.input));
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      setImmediate(() => child.emit('close', code, null));
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

export const json = (value) => ({ stdout: JSON.stringify(value) });
