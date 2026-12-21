import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { main } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { spawnGit } from '../src/mods.js';
import { executeOperation } from '../src/operations.js';
import { makeRoutes } from '../src/server.js';
import { makeWorkspace, sink } from './helpers.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const taskEntry = (name = 'audit', collect = 'echo exact command') => ({
  name, member: 'Ops', enabled: true, schedule: 'Mon *-*-* 09:00:00', size: 'small', prompt: 'prompt.md', collect,
  timeout_minutes: 20, project: 'demo',
});
const manifest = (name = 'alpha', extra = {}) => ({ name, description: 'Example mod', personas: 'agents',
  tasks: [taskEntry()], ui: 'web', ...extra });

function files(dir, value) {
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents/helper.md'), '# helper');
  fs.writeFileSync(path.join(dir, 'web/index.html'), '<h1>UI</h1>');
  fs.writeFileSync(path.join(dir, 'prompt.md'), '# prompt');
  fs.writeFileSync(path.join(dir, 'crewboss-mod.json'), JSON.stringify(value));
}

function setup({ mods, nextManifest = manifest(), initialManifest = manifest(), badClone = false, missing = false,
  noManifest = false, invalidJson = false } = {}) {
  const ws = makeWorkspace({ ...(mods ? { mods } : {}) });
  const modDir = path.join(ws.root, '.crewboss/mods/alpha');
  const calls = [];
  let dirty = false;
  let fail = null;
  const heads = new Map();
  if (mods?.alpha && !badClone && !missing) { files(modDir, initialManifest); heads.set(modDir, OLD); }
  const git = async (args, cwd) => {
    calls.push({ args, cwd });
    if (fail === args[0]) throw new Error(`git ${args[0]} failed: fatal: fake stderr tail`);
    if (args[0] === 'clone') {
      files(args.at(-1), badClone ? { ...initialManifest, name: 'Bad' } : initialManifest);
      if (noManifest) fs.rmSync(path.join(args.at(-1), 'crewboss-mod.json'), { force: true });
      if (invalidJson) fs.writeFileSync(path.join(args.at(-1), 'crewboss-mod.json'), '{broken');
      heads.set(args.at(-1), OLD);
      return '';
    }
    if (args[0] === 'status') return dirty ? ' M prompt.md' : '';
    if (args[0] === 'fetch') return '';
    if (args[0] === 'ls-remote') return 'ref: refs/heads/main\tHEAD\n' + NEW + '\tHEAD';
    if (args[0] === 'rev-parse') {
      if (args[1] === 'HEAD') return heads.get(cwd) ?? OLD;
      if (args[2]?.startsWith('refs/remotes/origin/')) return NEW;
      if (args[2] === 'v2^{commit}') return NEW;
      if (args[2] === `${OLD}^{commit}`) return OLD;
      return heads.get(cwd) ?? OLD;
    }
    if (args[0] === 'checkout') {
      heads.set(cwd, args.at(-1));
      if (args.at(-1) === NEW) files(cwd, nextManifest);
      else files(cwd, badClone ? { ...initialManifest, name: 'Bad' } : initialManifest);
      if (noManifest) fs.rmSync(path.join(cwd, 'crewboss-mod.json'), { force: true });
      if (invalidJson) fs.writeFileSync(path.join(cwd, 'crewboss-mod.json'), '{broken');
      return '';
    }
    if (args[0] === 'show') return JSON.stringify(nextManifest);
    if (args[0] === 'ls-tree') return 'helper.md\nnew.md';
    if (args[0] === 'log') return 'b123456 New change';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const run = async (argv, { stdin = { isTTY: false }, lock, cwd = ws.root } = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await main(['--config', ws.configPath, 'mod', ...argv], { cwd, env: {}, stdin, stdout, stderr, git, lock });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  return { ...ws, modDir, calls, git, run, setDirty: (v) => { dirty = v; }, setFail: (v) => { fail = v; } };
}

function config(f) { return JSON.parse(fs.readFileSync(f.configPath, 'utf8')); }
function tempFolders(f) { return fs.readdirSync(path.join(f.root, '.crewboss/mods')).filter((name) => name.startsWith('.add-') || name.startsWith('.install-')); }
function tty(answer) { const stream = new PassThrough(); stream.isTTY = true; queueMicrotask(() => stream.end(answer + '\n')); return stream; }

test('mod add expands github source and pins the full commit', async () => {
  const f = setup(); const result = await f.run(['add', 'github:owner/repo', '--yes']);
  assert.equal(result.code, 0);
  assert.equal(f.calls[0].args[2], 'https://github.com/owner/repo.git');
  assert.deepEqual(config(f).mods.alpha, { source: 'github:owner/repo', commit: OLD });
  assert.match(result.out, /Tasks, services, channels, and memory providers are disabled/);
});

test('mod add accepts HTTPS and local path sources', async () => {
  for (const source of ['https://example.com/mod.git', '.']) {
    const f = setup(); const result = await f.run(['add', source, '--yes']);
    assert.equal(result.code, 0);
    assert.equal(f.calls[0].args[2], source === '.' ? f.root : source);
    assert.equal(config(f).mods.alpha.source, source);
  }
});

test('mod add selects --ref and shows exact collect command in review', async () => {
  const f = setup(); const result = await f.run(['add', 'github:owner/repo', '--ref', 'v2', '--yes']);
  assert.equal(result.code, 0);
  assert.equal(config(f).mods.alpha.commit, NEW);
  assert.match(result.out, /runs commands: echo exact command/);
  assert.match(result.out, /Mon \*-\*-\* 09:00:00 \(read, member Ops\)/);
});

test('mod add review lists service commands and activation hint', async () => {
  const f = setup({ initialManifest: manifest('alpha', { services: [{ name: 'listen', command: ['node', 'listen.mjs'] }] }) });
  const result = await f.run(['add', 'github:owner/repo', '--yes']);
  assert.equal(result.code, 0);
  assert.match(result.out, /Services:\n  listen:.*runs commands: \["node","listen.mjs"\]/s);
  assert.match(result.out, /mods\.alpha\.services/);
});

test('mod add review lists channel commands and activation hint', async () => {
  const f = setup({ initialManifest: manifest('alpha', { channels: [{ name: 'chat', command: ['node', 'chat.mjs'] }] }) });
  const result = await f.run(['add', 'github:owner/repo', '--yes']);
  assert.equal(result.code, 0);
  assert.match(result.out, /Channels:\n  chat:.*runs commands: \["node","chat.mjs"\]/s);
  assert.match(result.out, /mods\.alpha\.channels/);
});

test('mod add accepts TTY yes and cancels TTY no', async () => {
  const yes = setup(); assert.equal((await yes.run(['add', 'github:a/b'], { stdin: tty('y') })).code, 0);
  const no = setup(); assert.equal((await no.run(['add', 'github:a/b'], { stdin: tty('n') })).code, 0);
  assert.equal(config(no).mods, undefined); assert.deepEqual(tempFolders(no), []);
});

test('mod add refuses non-TTY without --yes and cleans staging', async () => {
  const f = setup(); const result = await f.run(['add', 'github:a/b']);
  assert.equal(result.code, 1); assert.match(result.err, /requires a TTY/);
  assert.deepEqual(tempFolders(f), []);
});

test('mod add rejects installed name and invalid manifest and cleans staging', async () => {
  const existing = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } } });
  assert.match((await existing.run(['add', 'github:a/b', '--yes'])).err, /mod update/);
  assert.deepEqual(tempFolders(existing), []);
  const invalid = setup({ badClone: true });
  assert.match((await invalid.run(['add', 'github:a/b', '--yes'])).err, /invalid manifest name/);
  assert.deepEqual(tempFolders(invalid), []);
});

test('mod add reports a missing root manifest with source and commit and cleans staging', async () => {
  const f = setup({ noManifest: true });
  const result = await f.run(['add', 'github:owner/repo', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.err, /github:owner\/repo at a{12} has no crewboss-mod\.json at the repository root; it is not a crewboss mod/);
  assert.deepEqual(tempFolders(f), []);
});

test('mod add reports invalid manifest JSON with source and parse message and cleans staging', async () => {
  const f = setup({ invalidJson: true });
  const result = await f.run(['add', 'github:owner/repo', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.err, /github:owner\/repo: crewboss-mod\.json is not valid JSON: /);
  assert.deepEqual(tempFolders(f), []);
});

test('mod add reports git failure stderr tail and cleans staging', async () => {
  const f = setup(); f.setFail('clone');
  const result = await f.run(['add', 'github:a/b', '--yes']);
  assert.equal(result.code, 1); assert.match(result.err, /fake stderr tail/);
  assert.deepEqual(tempFolders(f), []);
});

test('mod config write preserves other keys and order with normalized JSON', async () => {
  const f = setup();
  fs.writeFileSync(f.configPath, JSON.stringify({ root: '.', tiers: config(f).tiers, preamble: 'rules' }));
  assert.equal((await f.run(['add', 'github:a/b', '--yes'])).code, 0);
  const raw = fs.readFileSync(f.configPath, 'utf8');
  assert.deepEqual(Object.keys(config(f)), ['root', 'tiers', 'preamble', 'mods']);
  assert.ok(raw.endsWith('\n')); assert.match(raw, /\n  "tiers":/);
});

test('mod list reports installed and missing mods with enabled tasks', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, tasks: ['audit'] }, beta: { source: 'github:c/d', commit: NEW } } });
  const result = await f.run(['list', '--json']);
  assert.equal(result.code, 0);
  const items = JSON.parse(result.out);
  assert.equal(items[0].installed, true); assert.deepEqual(items[0].enabledTasks, ['audit']);
  assert.equal(items[1].installed, false); assert.equal(items[0].commit, OLD.slice(0, 12));
});

test('mod list reports enabled services in human and JSON output', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, services: ['listen'] } } });
  assert.deepEqual(JSON.parse((await f.run(['list', '--json'])).out)[0].enabledServices, ['listen']);
  assert.match((await f.run(['list'])).out, /services: listen/);
});

test('mod update review lists added and changed service commands', async () => {
  const initial = manifest('alpha', { services: [{ name: 'listen', command: ['node', 'old.mjs'] }] });
  const next = manifest('alpha', { services: [{ name: 'listen', command: ['node', 'new.mjs'] },
    { name: 'worker', command: ['node', 'worker.mjs'] }] });
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } }, initialManifest: initial, nextManifest: next });
  const result = await f.run(['update', 'alpha', '--yes']);
  assert.equal(result.code, 0);
  assert.match(result.out, /Services: \+worker/);
  assert.match(result.out, /Changed service listen:.*old\.mjs.*new\.mjs.*runs commands/);
  const review = JSON.parse((await setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } }, initialManifest: initial, nextManifest: next }).run(['update', 'alpha', '--yes', '--json'])).out).review;
  assert.equal(review.services[0].runsCommands, true);
});

test('mod update reports unchanged commit', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } } });
  const result = await f.run(['update', 'alpha', '--ref', OLD, '--yes']);
  assert.equal(result.code, 0); assert.match(result.out, /already at/);
});

test('mod update shows commits and changed collect then pins new commit', async () => {
  const next = manifest('alpha', { tasks: [taskEntry('audit', 'echo changed command'), taskEntry('new')] });
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } }, nextManifest: next });
  const result = await f.run(['update', 'alpha', '--yes']);
  assert.equal(result.code, 0); assert.match(result.out, /b123456 New change/);
  assert.match(result.out, /Changed collect audit: echo exact command -> echo changed command/);
  assert.match(result.out, /Tasks: \+new/); assert.equal(config(f).mods.alpha.commit, NEW);
});

test('mod update refuses dirty checkout before fetch', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } } }); f.setDirty(true);
  const result = await f.run(['update', 'alpha', '--yes']);
  assert.equal(result.code, 1); assert.match(result.err, /local changes/);
  assert.equal(f.calls.some((call) => call.args[0] === 'fetch'), false);
});

test('mod remove refuses enabled UI and enabled tasks', async () => {
  const ui = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, ui: true } } });
  assert.match((await ui.run(['remove', 'alpha', '--yes'])).err, /disable mods\.alpha\.ui first/);
  const modTasks = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, tasks: ['audit'] } } });
  assert.match((await modTasks.run(['remove', 'alpha', '--yes'])).err, /remove mods.alpha.tasks first/);
});

test('mod remove refuses enabled services', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, services: ['listen'] } } });
  const result = await f.run(['remove', 'alpha', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.err, /remove mods\.alpha\.services first/);
});

test('mod remove refuses enabled channels', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD, channels: ['chat'] } } });
  const result = await f.run(['remove', 'alpha', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.err, /remove mods\.alpha\.channels first/);
});

test('mod remove confirms and deletes folder and config entry', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: OLD } } });
  const result = await f.run(['remove', 'alpha', '--yes']);
  assert.equal(result.code, 0); assert.equal(fs.existsSync(f.modDir), false);
  assert.deepEqual(config(f).mods, {});
});

test('mod install clones missing mod at pinned commit', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: NEW } }, missing: true });
  const result = await f.run(['install', '--json']);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.out)[0].status, 'cloned');
  assert.ok(f.calls.some((call) => call.args[0] === 'checkout' && call.args.at(-1) === NEW));
  assert.deepEqual(tempFolders(f), []);
});

test('mod install checks out pinned commit and refuses dirty checkout', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: NEW } } });
  assert.equal((await f.run(['install'])).code, 0);
  assert.ok(f.calls.some((call) => call.args[0] === 'checkout' && call.args.at(-1) === NEW));
  f.setDirty(true);
  assert.match((await f.run(['install'])).err, /local changes/);
});

test('mod install restores prior checkout if pinned manifest is invalid', async () => {
  const f = setup({ mods: { alpha: { source: 'github:a/b', commit: NEW } }, nextManifest: manifest('wrong') });
  const result = await f.run(['install']);
  assert.equal(result.code, 1);
  assert.match(result.err, /manifest name must match/);
  assert.equal(f.calls.at(-1).args.at(-1), OLD);
});

test('git runner spawns argv without shell and reports stderr tail', async () => {
  const calls = [];
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { child.stderr.end('fatal: fake failure'); child.emit('close', 1); });
    return child;
  };
  await assert.rejects(spawnGit(['clone', '--', 'github:a/b', '/tmp/fake'], '/tmp', fakeSpawn), /fatal: fake failure/);
  assert.equal(calls[0].command, 'git'); assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(calls[0].options.env.GCM_INTERACTIVE, 'never');
  assert.deepEqual(calls[0].args, ['clone', '--', 'github:a/b', '/tmp/fake']);
});

test('git runner inherits env and gives network and local operations separate timeouts', async () => {
  const calls = [];
  const delays = [];
  const fakeSpawn = (_command, args, options) => {
    calls.push({ args, options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  const timers = { setTimer: (_callback, delay) => { delays.push(delay); return 1; }, clearTimer: () => {} };
  await spawnGit(['fetch'], '/tmp', fakeSpawn, { env: { PATH: '/fake', GIT_TERMINAL_PROMPT: '1' }, ...timers });
  await spawnGit(['status'], '/tmp', fakeSpawn, timers);
  assert.equal(calls[0].options.env.PATH, '/fake');
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(calls[0].options.env.GCM_INTERACTIVE, 'never');
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(delays, [300_000, 60_000]);
});

test('git runner kills the process group on timeout and names the operation', async () => {
  const killed = [];
  const fakeSpawn = () => {
    const child = new EventEmitter(); child.pid = 12345;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    return child;
  };
  await assert.rejects(spawnGit(['fetch'], '/tmp', fakeSpawn,
    { timeoutMs: 10, kill: (pid, signal) => killed.push([pid, signal]) }), /git fetch timed out after 0.01s/);
  assert.deepEqual(killed, [[-12345, 'SIGKILL']]);
});

test('mod add suggests credentials for authenticated GitHub clone failures only', async () => {
  for (const [source, hinted] of [['github:a/b', true], ['https://example.com/mod.git', true], ['.', false]]) {
    const ws = makeWorkspace(); const stdout = sink(); const stderr = sink();
    const code = await main(['--config', ws.configPath, 'mod', 'add', source, '--yes'], {
      cwd: ws.root, env: {}, stdout, stderr,
      git: async () => { throw new Error('git clone failed: Authentication failed'); },
    });
    assert.equal(code, 1);
    assert.equal(stderr.text().includes('private repositories need git credentials'), hinted);
  }
});

function searchFixture(mods = {}) {
  const ws = makeWorkspace({ mods });
  const run = async (argv, fakeFetch, env = {}) => {
    const stdout = sink(); const stderr = sink();
    const code = await main(['--config', ws.configPath, 'mod', 'search', ...argv], {
      cwd: ws.root, env, stdout, stderr, fetch: fakeFetch,
    });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  return { ...ws, run };
}

const foundRepo = { full_name: 'owner/office', stargazers_count: 42,
  updated_at: '2026-11-25T11:00:00Z', description: 'A sample office' };
const searchResponse = (items = [foundRepo], status = 200, reset = null) => ({
  ok: status === 200, status, headers: { get: () => reset }, json: async () => ({ items }),
});

test('mod search encodes query and applies GitHub headers without a token', async () => {
  const f = searchFixture(); let url; let options;
  const result = await f.run(['office UI'], async (u, o) => { url = new URL(u); options = o; return searchResponse(); });
  assert.equal(result.code, 0);
  assert.equal(url.searchParams.get('q'), 'topic:crewboss-mod office UI');
  assert.equal(url.searchParams.get('sort'), 'stars');
  assert.equal(url.searchParams.get('order'), 'desc');
  assert.equal(url.searchParams.get('per_page'), '20');
  assert.equal(options.headers.Accept, 'application/vnd.github+json');
  assert.equal(options.headers['User-Agent'], `crewboss/${VERSION}`);
  assert.equal(options.headers.Authorization, undefined);
  assert.ok(options.signal instanceof AbortSignal);
  assert.match(result.out, /crewboss mod add github:owner\/office/);
});

test('mod search sends a GitHub token and marks configured sources installed', async () => {
  const f = searchFixture({ office: { source: 'github:owner/office', commit: OLD } });
  let authorization;
  const result = await f.run(['--json'], async (_url, options) => {
    authorization = options.headers.Authorization; return searchResponse();
  }, { GITHUB_TOKEN: 'fake-token' });
  assert.equal(authorization, 'Bearer fake-token');
  assert.deepEqual(JSON.parse(result.out), [{ full_name: 'owner/office', stars: 42, updated_at: '2026-11-25',
    description: 'A sample office', installed: true, install_command: 'crewboss mod add github:owner/office' }]);
  assert.equal(result.code, 0);
});

test('mod search recognizes installed HTTPS GitHub sources', async () => {
  const f = searchFixture({ office: { source: 'https://github.com/Owner/Office.git', commit: OLD } });
  const result = await f.run([], async () => searchResponse());
  assert.equal(result.code, 0);
  assert.match(result.out, /\[installed\]/);
});

test('mod search reports rate limits with reset time', async () => {
  const f = searchFixture();
  const result = await f.run([], async () => searchResponse([], 429, '1795651200'));
  assert.equal(result.code, 1);
  assert.match(result.err, /rate limit exceeded.*resets at 2026-11-26T00:00:00.000Z/);
});

test('mod search reports network failures', async () => {
  const f = searchFixture();
  const result = await f.run([], async () => { throw new Error('offline'); });
  assert.equal(result.code, 1); assert.match(result.err, /network failure: offline/);
});

test('mod search reports empty results', async () => {
  const f = searchFixture();
  const result = await f.run([], async () => searchResponse([]));
  assert.equal(result.code, 0); assert.match(result.out, /No mods found/);
});

test('mod search enforces limit bounds and passes the maximum', async () => {
  const f = searchFixture(); let perPage;
  const fakeFetch = async (url) => { perPage = new URL(url).searchParams.get('per_page'); return searchResponse([]); };
  for (const limit of ['0', '51', '1.5', 'abc']) {
    const result = await f.run(['--limit', limit], fakeFetch);
    assert.equal(result.code, 2); assert.match(result.err, /integer from 1 to 50/);
  }
  assert.equal((await f.run(['--limit=-1'], fakeFetch)).code, 2);
  assert.equal((await f.run(['--limit', '50'], fakeFetch)).code, 0);
  assert.equal(perPage, '50');
});

test('mod operations take the shared lock', async () => {
  const f = setup(); let taken = '';
  const result = await f.run(['list'], { lock: (file) => { taken = file; return () => {}; } });
  assert.equal(result.code, 0); assert.equal(taken, path.join(f.root, '.crewboss/mods/.lock'));
});

test('registry mod_add, mod_update, and mod_remove return plans without confirm and apply with confirm: true', async () => {
  const next = manifest('alpha', {
    tasks: [taskEntry('audit', 'echo updated command')],
    services: [{ name: 'worker', command: ['node', 'worker.mjs'] }],
  });
  const f = setup({ nextManifest: next });
  const cfg = () => loadConfig(f.configPath, { skipMods: true });
  const ctx = () => ({ config: cfg(), cwd: f.root, git: f.git, env: {}, stderr: sink() });

  // mod_add without confirm returns plan with commands and mutates nothing.
  const addPlan = await executeOperation('mod_add', { source: 'github:owner/repo' }, ctx());
  assert.equal(addPlan.status, 'plan');
  assert.equal(addPlan.review.name, 'alpha');
  assert.equal(addPlan.review.tasks[0].collect, 'echo exact command');
  assert.equal(config(f).mods, undefined);
  assert.equal(fs.existsSync(f.modDir), false);
  assert.deepEqual(tempFolders(f), []);

  // mod_add with confirm: true installs the mod.
  const added = await executeOperation('mod_add', { source: 'github:owner/repo', confirm: true }, ctx());
  assert.equal(added.status, 'installed');
  assert.equal(config(f).mods.alpha.commit, OLD);
  assert.equal(fs.existsSync(f.modDir), true);

  // mod_list through HTTP route sees the installed mod.
  const routes = makeRoutes({ config: cfg(), git: f.git, stderr: sink() });
  const listRoute = routes.find(([method, pattern]) => method === 'GET' && pattern.test('/api/mods'));
  const listed = await listRoute[2]([], new URLSearchParams(), {}, {});
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'alpha');
  assert.equal(listed[0].installed, true);

  // mod_update without confirm returns plan with changes/commands and leaves pinned commit untouched.
  const updPlan = await executeOperation('mod_update', { name: 'alpha' }, ctx());
  assert.equal(updPlan.status, 'plan');
  assert.equal(updPlan.review.to, NEW);
  assert.equal(updPlan.review.changes.changedCollect[0].to, 'echo updated command');
  assert.equal(updPlan.review.services[0].name, 'worker');
  assert.equal(config(f).mods.alpha.commit, OLD);

  // mod_update with confirm: true updates to NEW.
  const updated = await executeOperation('mod_update', { name: 'alpha', confirm: true }, ctx());
  assert.equal(updated.status, 'updated');
  assert.equal(config(f).mods.alpha.commit, NEW);

  // mod_remove without confirm returns plan and keeps mod intact.
  const rmPlan = await executeOperation('mod_remove', { name: 'alpha' }, ctx());
  assert.equal(rmPlan.status, 'plan');
  assert.equal(rmPlan.name, 'alpha');
  assert.equal(fs.existsSync(f.modDir), true);
  assert.ok(config(f).mods.alpha);

  // mod_remove with confirm: true deletes folder and config entry.
  const removed = await executeOperation('mod_remove', { name: 'alpha', confirm: true }, ctx());
  assert.equal(removed.status, 'removed');
  assert.equal(fs.existsSync(f.modDir), false);
  assert.deepEqual(config(f).mods, {});
});
