/** Git-backed mod installation. All git calls use an argv array and an injectable spawn. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE, validateModManifest } from './config.js';
import { importTeam } from './export.js';
import { acquireLock } from './lock.js';
import { isDir, isFile } from './fsutil.js';
import { openStore } from './store.js';

const SHA = /^[0-9a-f]{40}$/i;
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PRIVATE_REPO_HINT = 'private repositories need git credentials (for example an SSH URL: git@github.com:owner/repo.git)';

function gitSource(source, cwd) {
  if (source.startsWith('github:')) {
    const repo = source.slice(7);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('invalid github:owner/repo source');
    return `https://github.com/${repo}.git`;
  }
  if (/^(https:\/\/|ssh:\/\/|git@)[^\s]+/.test(source)) return source;
  const local = path.resolve(cwd, source);
  if (!isDir(local)) throw new Error(`local git source is not a folder: ${local}`);
  return local;
}

/** Default runner; tests can inject git(args, cwd) instead of spawning a CLI. */
export function spawnGit(args, cwd, spawn = nodeSpawn, {
  env = process.env, timeoutMs = ['clone', 'fetch', 'ls-remote'].includes(args[0]) ? 300_000 : 60_000,
  kill = process.kill, setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn('git', args, { cwd, shell: false, detached: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } }); }
    catch (err) { reject(new Error(`git ${args[0]}: ${err.message}`)); return; }
    let out = '';
    let errOut = '';
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimer(timer);
      if (error) reject(error); else resolve(out.trim());
    };
    const timer = setTimer(() => {
      try { if (child.pid) kill(-child.pid, 'SIGKILL'); else child.kill?.('SIGKILL'); }
      catch { try { child.kill?.('SIGKILL'); } catch {} }
      finish(new Error(`git ${args[0]} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { errOut = (errOut + chunk).slice(-4096); });
    child.on('error', (err) => finish(new Error(`git ${args[0]}: ${err.message}`)));
    child.on('close', (code) => finish(code === 0 ? null
      : new Error(`git ${args[0]} failed (${code}): ${errOut.trim().slice(-1200)}`)));
  });
}

async function clone(git, source, dest, base, cwd) {
  try { await git(['clone', '--', gitSource(source, cwd), dest], base); }
  catch (err) {
    if (/^(github:|https:\/\/)/.test(source) &&
        /authenticat|credentials|permission denied|could not read username|repository not found|access denied|403|401/i.test(err.message)) {
      throw new Error(`${err.message}\n${PRIVATE_REPO_HINT}`);
    }
    throw err;
  }
}

function githubRepo(source) {
  const match = source?.match(/^(?:github:|https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return match?.[1].toLowerCase() ?? null;
}

async function searchMods(mods, args, { fetch, env, stdout }) {
  const params = new URLSearchParams({ q: `topic:crewboss-mod${args.query ? ` ${args.query}` : ''}`,
    sort: 'stars', order: 'desc', per_page: String(args.limit ?? 20) });
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': `crewboss/${VERSION}` };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  let response;
  try {
    response = await fetch(`https://api.github.com/search/repositories?${params}`, {
      headers, signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`GitHub mod search network failure: ${err.message}`);
  }
  if (response.status === 403 || response.status === 429) {
    const reset = response.headers?.get('x-ratelimit-reset');
    const date = reset && Number.isFinite(Number(reset)) ? new Date(Number(reset) * 1000).toISOString() : null;
    throw new Error(`GitHub mod search rate limit exceeded${date ? `; resets at ${date}` : ''}`);
  }
  if (!response.ok) throw new Error(`GitHub mod search failed (HTTP ${response.status})`);
  let data;
  try { data = await response.json(); }
  catch (err) { throw new Error(`GitHub mod search returned invalid JSON: ${err.message}`); }
  const installedSources = new Set(Object.values(mods).map((entry) => githubRepo(entry.source)).filter(Boolean));
  const items = (data.items ?? []).map((repo) => ({
    full_name: repo.full_name, stars: repo.stargazers_count, updated_at: repo.updated_at?.slice(0, 10) ?? '',
    description: repo.description ?? '', installed: installedSources.has(repo.full_name.toLowerCase()),
    install_command: `crewboss mod add github:${repo.full_name}`,
  }));
  if (args.json) stdout.write(JSON.stringify(items) + '\n');
  else if (!items.length) stdout.write('No mods found.\n');
  else for (const item of items) stdout.write(`${item.full_name}  ★${item.stars}  ${item.updated_at}  ${item.description.replace(/\s+/g, ' ')}  ${item.install_command}${item.installed ? '  [installed]' : ''}\n`);
  return 0;
}

function readData(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function writeMods(file, mods) {
  const data = readData(file);
  data.mods = mods;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: fs.statSync(file).mode });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function manifestAt(dir) { return readData(path.join(dir, 'crewboss-mod.json')); }
function importExportedTeam(config, dir, { dryRun = false } = {}) {
  if (!isFile(path.join(dir, 'team.json'))) return null;
  const store = openStore(config.root);
  try { return importTeam(config, store, dir, { dryRun }); }
  finally { store.close(); }
}
function sourceManifestAt(dir, source, sha) {
  try { return manifestAt(dir); }
  catch (err) {
    if (err.code === 'ENOENT') throw new Error(`${source} at ${sha.slice(0, 12)} has no crewboss-mod.json at the repository root; it is not a crewboss mod`);
    throw new Error(`${source}: crewboss-mod.json is not valid JSON: ${err.message}`);
  }
}
function validateSourceManifest(dir, name, source, sha) {
  // Read first so absent and unreadable/malformed files have source-oriented diagnostics.
  sourceManifestAt(dir, source, sha);
  try { return validateModManifest(dir, name); }
  catch (err) {
    if (/invalid manifest JSON:/.test(err.message)) {
      throw new Error(`${source}: crewboss-mod.json is not valid JSON: ${err.message.split('invalid manifest JSON: ').at(-1)}`);
    }
    throw err;
  }
}
function personas(dir, manifest) {
  if (!manifest.personas) return [];
  return fs.readdirSync(path.join(dir, manifest.personas)).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3)).sort();
}
function summary(dir, manifest, sha, source) {
  return { name: manifest.name, description: manifest.description ?? '', source, commit: sha,
    personas: personas(dir, manifest), tasks: (manifest.tasks ?? []).map((t) => ({ name: t.name, member: t.member,
      ...(t.schedule ? { schedule: t.schedule } : t.every_minutes ? { every_minutes: t.every_minutes } : {}),
      mode: t.mode ?? 'read', ...(t.collect ? { collect: t.collect, runsCommands: true } : {}) })),
    services: (manifest.services ?? []).map((s) => ({ name: s.name, description: s.description ?? '', command: s.command, runsCommands: true })),
    channels: (manifest.channels ?? []).map((c) => ({ name: c.name, description: c.description ?? '', command: c.command, runsCommands: true })),
    ui: manifest.ui ?? null };
}
function displaySummary(item, stdout) {
  stdout.write(`Name: ${item.name}\nDescription: ${item.description}\nSource: ${item.source}\nCommit: ${item.commit}\n`);
  stdout.write(`Personas: ${item.personas.join(', ') || 'none'}\nTasks:\n`);
  for (const t of item.tasks) {
    const cadence = t.schedule ?? (t.every_minutes ? `every ${t.every_minutes}m` : 'adaptive');
    stdout.write(`  ${t.name}: ${cadence} (${t.mode}, member ${t.member})${t.collect ? `\n    runs commands: ${t.collect}` : ''}\n`);
  }
  stdout.write('Services:\n');
  for (const service of item.services) stdout.write(`  ${service.name}: ${service.description}\n    runs commands: ${JSON.stringify(service.command)}\n`);
  stdout.write('Channels:\n');
  for (const channel of item.channels) stdout.write(`  ${channel.name}: ${channel.description}\n    runs commands: ${JSON.stringify(channel.command)}\n`);
  stdout.write(`UI: ${item.ui ?? 'none'}\n`);
}
async function confirm({ yes, stdin, stderr, action = 'Install' }) {
  if (yes) return true;
  if (!stdin.isTTY) throw new Error('confirmation requires a TTY; use --yes to proceed');
  stderr.write(`${action}? [y/N] `);
  return new Promise((resolve) => {
    let answer = '';
    const onData = (chunk) => {
      answer += chunk;
      if (!answer.includes('\n') && !answer.includes('\r')) return;
      stdin.off('data', onData);
      resolve(/^y(?:es)?$/i.test(answer.trim()));
    };
    stdin.on('data', onData);
    stdin.once('end', () => resolve(false));
    stdin.resume?.();
  });
}

async function head(git, dir, ref, { remote = false } = {}) {
  let target = ref;
  if (!target && remote) {
    const remoteHead = await git(['ls-remote', '--symref', 'origin', 'HEAD'], dir);
    target = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD/m)?.[1];
    if (!target) throw new Error('could not resolve remote default branch');
  }
  if (!target) target = 'HEAD';
  const candidates = !remote || SHA.test(target) ? [`${target}^{commit}`, `refs/remotes/origin/${target}^{commit}`]
    : [`refs/remotes/origin/${target}^{commit}`, `${target}^{commit}`];
  let last;
  for (const candidate of candidates) {
    try {
      const sha = await git(['rev-parse', '--verify', candidate], dir);
      if (!SHA.test(sha)) throw new Error(`git returned invalid commit: ${sha}`);
      return sha;
    } catch (err) { last = err; }
  }
  throw last;
}

async function checkoutPinned(git, dir, sha) {
  try { await git(['checkout', '--detach', sha], dir); }
  catch {
    await git(['fetch', 'origin', sha], dir);
    await git(['checkout', '--detach', sha], dir);
  }
}

function requireClean(output, name) {
  if (output.trim()) throw new Error(`mod ${name} has local changes; clean the folder before continuing`);
}
function diffManifest(oldManifest, next) {
  const diff = (a, b) => ({ added: b.filter((x) => !a.includes(x)), removed: a.filter((x) => !b.includes(x)) });
  const oldNames = (oldManifest.tasks ?? []).map((t) => t.name);
  const newNames = (next.tasks ?? []).map((t) => t.name);
  const changedCollect = newNames.filter((name) => oldNames.includes(name) &&
    (oldManifest.tasks.find((t) => t.name === name).collect ?? null) !== (next.tasks.find((t) => t.name === name).collect ?? null))
    .map((name) => ({ name, from: oldManifest.tasks.find((t) => t.name === name).collect ?? null,
      to: next.tasks.find((t) => t.name === name).collect ?? null }));
  const oldServices = (oldManifest.services ?? []).map((s) => s.name);
  const newServices = (next.services ?? []).map((s) => s.name);
  const changedServices = (next.services ?? []).filter((service) => oldServices.includes(service.name) &&
    JSON.stringify(oldManifest.services.find((old) => old.name === service.name).command) !== JSON.stringify(service.command))
    .map((service) => ({ name: service.name, from: oldManifest.services.find((old) => old.name === service.name).command, to: service.command, runsCommands: true }));
  const oldChannels = (oldManifest.channels ?? []).map((c) => c.name);
  const newChannels = (next.channels ?? []).map((c) => c.name);
  const changedChannels = (next.channels ?? []).filter((channel) => oldChannels.includes(channel.name) &&
    JSON.stringify(oldManifest.channels.find((old) => old.name === channel.name).command) !== JSON.stringify(channel.command))
    .map((channel) => ({ name: channel.name, from: oldManifest.channels.find((old) => old.name === channel.name).command, to: channel.command, runsCommands: true }));
  return { personas: diff(oldManifest._personas ?? [], next._personas ?? []), tasks: diff(oldNames, newNames),
    services: diff(oldServices, newServices), channels: diff(oldChannels, newChannels), changedCollect, changedServices, changedChannels };
}

export async function runModCommand(config, action, args, {
  cwd = process.cwd(), stdin = process.stdin, stdout = process.stdout, stderr = process.stderr,
  spawn = nodeSpawn, git: injectedGit, lock = acquireLock, fetch = globalThis.fetch, env = process.env,
} = {}) {
  const git = injectedGit ?? ((argv, dir) => spawnGit(argv, dir, spawn));
  const base = path.join(config.root, '.crewboss', 'mods');
  const configFile = config.path;
  if (action === 'search') return searchMods(readData(configFile).mods ?? {}, args, { fetch, env, stdout });
  fs.mkdirSync(base, { recursive: true });
  const release = lock(path.join(base, '.lock'));
  if (!release) throw new Error('another mod operation is running');
  const emit = (value) => args.json ? stdout.write(JSON.stringify(value) + '\n') : stdout.write(`${value}\n`);
  try {
    const data = readData(configFile);
    const mods = data.mods ?? {};
    if (action === 'list') {
      const items = Object.entries(mods).map(([name, entry]) => {
        const dir = path.join(base, name);
        const installed = isFile(path.join(dir, 'crewboss-mod.json'));
        return { name, source: entry.source ?? null, commit: entry.commit?.slice(0, 12) ?? null,
          installed, description: installed ? manifestAt(dir).description ?? '' : '', enabledTasks: entry.tasks ?? [], enabledServices: entry.services ?? [], enabledChannels: entry.channels ?? [] };
      });
      if (args.json) emit(items);
      else for (const item of items) emit(`${item.name}  ${item.commit ?? '-'}  ${item.installed ? 'installed' : 'missing'}  ${item.source ?? '-'}  ${item.description}  tasks: ${item.enabledTasks.join(', ') || 'none'}  services: ${item.enabledServices.join(', ') || 'none'}  channels: ${item.enabledChannels.join(', ') || 'none'}`);
      return 0;
    }
    if (action === 'add') {
      const temp = fs.mkdtempSync(path.join(base, '.add-'));
      try {
        await clone(git, args.source, temp, base, cwd);
        const sha = await head(git, temp, args.ref);
        await git(['checkout', '--detach', sha], temp);
        const manifest = sourceManifestAt(temp, args.source, sha);
        if (!NAME_RE.test(manifest.name ?? '')) throw new Error(`invalid manifest name: ${JSON.stringify(manifest.name)}`);
        validateModManifest(temp, manifest.name);
        const name = manifest.name;
        const target = path.join(base, name);
        if (Object.hasOwn(mods, name) || fs.existsSync(target)) throw new Error(`mod ${name} is already installed; use mod update`);
        const review = summary(temp, manifest, sha, args.source);
        if (args.json) emit({ review }); else displaySummary(review, stdout);
        if (!await confirm({ ...args, stdin, stdout, stderr })) { emit(args.json ? { status: 'cancelled' } : 'Cancelled.'); return 0; }
        importExportedTeam(config, temp, { dryRun: true });
        fs.renameSync(temp, target);
        try { writeMods(configFile, { ...mods, [name]: { source: args.source, commit: sha } }); }
        catch (err) { fs.renameSync(target, temp); throw err; }
        const team = importExportedTeam(config, target);
        emit(args.json ? { status: 'installed', ...review, ...(team ? { team: team.team.name } : {}) }
          : `Installed ${name} at ${sha}.${team ? ` Imported team ${team.team.name}.` : ''} Tasks, services, and channels are disabled. Enable them in mods.${name}.tasks, mods.${name}.services, or mods.${name}.channels in crewboss.json, then run crewboss install.`);
        return 0;
      } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    }
    const name = args.name;
    if (action === 'install') {
      const results = [];
      for (const [modName, entry] of Object.entries(mods)) {
        try {
          if (!entry.source || !entry.commit || !SHA.test(entry.commit)) throw new Error(`mod ${modName} needs a source and full pinned commit`);
          const dir = path.join(base, modName);
          if (!fs.existsSync(dir)) {
            const temp = fs.mkdtempSync(path.join(base, '.install-'));
            try {
              await clone(git, entry.source, temp, base, cwd);
              await checkoutPinned(git, temp, entry.commit);
              validateSourceManifest(temp, modName, entry.source, entry.commit);
              importExportedTeam(config, temp, { dryRun: true });
              fs.renameSync(temp, dir);
              importExportedTeam(config, dir);
              results.push({ name: modName, status: 'cloned', commit: entry.commit });
            } finally { fs.rmSync(temp, { recursive: true, force: true }); }
          } else {
            requireClean(await git(['status', '--porcelain'], dir), modName);
            const current = await git(['rev-parse', 'HEAD'], dir);
            if (current !== entry.commit) {
              await git(['fetch', 'origin'], dir);
              await checkoutPinned(git, dir, entry.commit);
              try { validateSourceManifest(dir, modName, entry.source, entry.commit); }
              catch (err) { await git(['checkout', '--detach', current], dir); throw err; }
            }
            results.push({ name: modName, status: current === entry.commit ? 'current' : 'checked out', commit: entry.commit });
          }
        } catch (err) {
          results.push({ name: modName, status: 'error', error: err.message });
          stderr.write(`crewboss: error: ${modName}: ${err.message}\n`);
        }
      }
      if (args.json) emit(results); else for (const item of results) emit(`${item.name}: ${item.status} ${item.commit ?? item.error}`);
      return results.some((item) => item.status === 'error') ? 1 : 0;
    }
    if (!Object.hasOwn(mods, name)) throw new Error(`mod ${name} is not configured`);
    const dir = path.join(base, name);
    if (action === 'remove') {
      if (data.ui === `mod:${name}`) throw new Error(`mod ${name} is used by ui; change ui first`);
      if (mods[name].tasks?.length) throw new Error(`mod ${name} has enabled tasks; remove mods.${name}.tasks first`);
      if (mods[name].services?.length) throw new Error(`mod ${name} has enabled services; remove mods.${name}.services first`);
      if (mods[name].channels?.length) throw new Error(`mod ${name} has enabled channels; remove mods.${name}.channels first`);
      if (!await confirm({ ...args, stdin, stderr, action: 'Remove' })) { emit('Cancelled.'); return 0; }
      const retired = path.join(base, `.remove-${name}-${process.pid}`);
      if (fs.existsSync(dir)) fs.renameSync(dir, retired);
      try {
        const next = { ...mods }; delete next[name]; writeMods(configFile, next);
      } catch (err) { if (fs.existsSync(retired)) fs.renameSync(retired, dir); throw err; }
      fs.rmSync(retired, { recursive: true, force: true });
      emit(`Removed ${name}.`);
      return 0;
    }
    if (!isDir(dir)) throw new Error(`mod ${name} is missing; run crewboss mod install`);
    requireClean(await git(['status', '--porcelain'], dir), name);
    const old = await git(['rev-parse', 'HEAD'], dir);
    if (mods[name].commit && old !== mods[name].commit) {
      throw new Error(`mod ${name} is at ${old}, not its configured commit ${mods[name].commit}; run crewboss mod install first`);
    }
    await git(['fetch', 'origin'], dir);
    const sha = await head(git, dir, args.ref, { remote: true });
    if (old === sha) { emit(args.json ? { name, status: 'current', commit: sha } : `${name} is already at ${sha}.`); return 0; }
    const oldManifest = manifestAt(dir);
    oldManifest._personas = personas(dir, oldManifest);
    let nextManifest;
    try { nextManifest = JSON.parse(await git(['show', `${sha}:crewboss-mod.json`], dir)); }
    catch (err) {
      if (/crewboss-mod\.json/.test(err.message) && /path .* does not exist|does not exist in/.test(err.message)) {
        throw new Error(`${mods[name].source} at ${sha.slice(0, 12)} has no crewboss-mod.json at the repository root; it is not a crewboss mod`);
      }
      if (err instanceof SyntaxError) throw new Error(`${mods[name].source}: crewboss-mod.json is not valid JSON: ${err.message}`);
      throw err;
    }
    nextManifest._personas = nextManifest.personas
      ? (await git(['ls-tree', '--name-only', `${sha}:${nextManifest.personas}`], dir)).split('\n').filter((item) => item.endsWith('.md')).map((item) => item.slice(0, -3)).sort()
      : [];
    const changes = diffManifest(oldManifest, nextManifest);
    const commits = await git(['log', '--oneline', `${old}..${sha}`], dir);
    const review = { name, source: mods[name].source, from: old, to: sha, commits, changes,
      services: (nextManifest.services ?? []).map((service) => ({ name: service.name, description: service.description ?? '', command: service.command, runsCommands: true })),
      channels: (nextManifest.channels ?? []).map((channel) => ({ name: channel.name, description: channel.description ?? '', command: channel.command, runsCommands: true })) };
    if (args.json) emit({ review }); else {
      stdout.write(`Update ${name}: ${old} -> ${sha}\n${commits}\n`);
      stdout.write(`Personas: +${changes.personas.added.join(', ')} -${changes.personas.removed.join(', ')}\n`);
      stdout.write(`Tasks: +${changes.tasks.added.join(', ')} -${changes.tasks.removed.join(', ')}\n`);
      stdout.write(`Services: +${changes.services.added.join(', ')} -${changes.services.removed.join(', ')}\n`);
      for (const service of review.services) stdout.write(`  ${service.name}: runs commands: ${JSON.stringify(service.command)}\n`);
      stdout.write(`Channels: +${changes.channels.added.join(', ')} -${changes.channels.removed.join(', ')}\n`);
      for (const channel of review.channels) stdout.write(`  ${channel.name}: runs commands: ${JSON.stringify(channel.command)}\n`);
      for (const service of changes.changedServices) stdout.write(`Changed service ${service.name}: ${JSON.stringify(service.from)} -> ${JSON.stringify(service.to)} (runs commands)\n`);
      for (const channel of changes.changedChannels) stdout.write(`Changed channel ${channel.name}: ${JSON.stringify(channel.from)} -> ${JSON.stringify(channel.to)} (runs commands)\n`);
      for (const item of changes.changedCollect) stdout.write(`Changed collect ${item.name}: ${item.from ?? '(none)'} -> ${item.to ?? '(none)'} (runs commands)\n`);
    }
    if (!await confirm({ ...args, stdin, stdout, stderr })) { emit(args.json ? { status: 'cancelled' } : 'Cancelled.'); return 0; }
    await git(['checkout', '--detach', sha], dir);
    try {
      validateSourceManifest(dir, name, mods[name].source, sha);
      writeMods(configFile, { ...mods, [name]: { ...mods[name], commit: sha } });
    } catch (err) { await git(['checkout', '--detach', old], dir); throw err; }
    emit(args.json ? { status: 'updated', ...review } : `Updated ${name} to ${sha}.`);
    return 0;
  } finally { release(); }
}
