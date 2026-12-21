/** Git-backed mod installation. All git calls use an argv array and an injectable spawn. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE, validateModManifest } from './config.js';
import { importTeam } from './export.js';
import { isDir, isFile } from './fsutil.js';
import { acquireLock } from './lock.js';
import { withMemoryStore } from './memory-store.js';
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

async function importExportedTeam(config, dir, { dryRun = false } = {}) {
  if (!isFile(path.join(dir, 'team.json'))) return null;
  const store = openStore(config.root);
  try { return await importTeam(config, withMemoryStore(store, config), dir, { dryRun }); }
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

function skills(dir, manifest) {
  if (!manifest.skills) return [];
  const base = path.join(dir, manifest.skills);
  return fs.readdirSync(base).filter((name) => NAME_RE.test(name) && isDir(path.join(base, name))).sort();
}

function summary(dir, manifest, sha, source) {
  return {
    name: manifest.name,
    description: manifest.description ?? '',
    source,
    commit: sha,
    personas: personas(dir, manifest),
    skills: skills(dir, manifest),
    tasks: (manifest.tasks ?? []).map((t) => ({
      name: t.name,
      member: t.member,
      ...(t.schedule ? { schedule: t.schedule } : t.every_minutes ? { every_minutes: t.every_minutes } : {}),
      mode: t.mode ?? 'read',
      ...(t.collect ? { collect: t.collect, runsCommands: true } : {}),
    })),
    services: (manifest.services ?? []).map((s) => ({ name: s.name, description: s.description ?? '', command: s.command, runsCommands: true })),
    channels: (manifest.channels ?? []).map((c) => ({ name: c.name, description: c.description ?? '', command: c.command, runsCommands: true })),
    memory: manifest.memory ?? null,
    ui: manifest.ui ?? null,
  };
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
    .map((name) => ({
      name,
      from: oldManifest.tasks.find((t) => t.name === name).collect ?? null,
      to: next.tasks.find((t) => t.name === name).collect ?? null,
    }));
  const oldServices = (oldManifest.services ?? []).map((s) => s.name);
  const newServices = (next.services ?? []).map((s) => s.name);
  const changedServices = (next.services ?? []).filter((service) => oldServices.includes(service.name) &&
    JSON.stringify(oldManifest.services.find((old) => old.name === service.name).command) !== JSON.stringify(service.command))
    .map((service) => ({
      name: service.name,
      from: oldManifest.services.find((old) => old.name === service.name).command,
      to: service.command,
      runsCommands: true,
    }));
  const oldChannels = (oldManifest.channels ?? []).map((c) => c.name);
  const newChannels = (next.channels ?? []).map((c) => c.name);
  const changedChannels = (next.channels ?? []).filter((channel) => oldChannels.includes(channel.name) &&
    JSON.stringify(oldManifest.channels.find((old) => old.name === channel.name).command) !== JSON.stringify(channel.command))
    .map((channel) => ({
      name: channel.name,
      from: oldManifest.channels.find((old) => old.name === channel.name).command,
      to: channel.command,
      runsCommands: true,
    }));
  return {
    personas: diff(oldManifest._personas ?? [], next._personas ?? []),
    tasks: diff(oldNames, newNames),
    services: diff(oldServices, newServices),
    channels: diff(oldChannels, newChannels),
    changedCollect,
    changedServices,
    changedChannels,
  };
}

function withModLock(config, lock, fn) {
  const base = path.join(config.root, '.crewboss', 'mods');
  fs.mkdirSync(base, { recursive: true });
  const release = (lock ?? acquireLock)(path.join(base, '.lock'));
  if (!release) throw new Error('another mod operation is running');
  const finish = () => release();
  try {
    const result = fn(base);
    return result && typeof result.then === 'function' ? result.finally(finish) : (finish(), result);
  } catch (err) {
    finish();
    throw err;
  }
}

export async function searchMods(config, { query = '', limit = 20 } = {}, { fetch = globalThis.fetch, env = process.env } = {}) {
  const mods = readData(config.path).mods ?? {};
  const params = new URLSearchParams({
    q: `topic:crewboss-mod${query ? ` ${query}` : ''}`,
    sort: 'stars',
    order: 'desc',
    per_page: String(limit ?? 20),
  });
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
  return (data.items ?? []).map((repo) => ({
    full_name: repo.full_name,
    stars: repo.stargazers_count,
    updated_at: repo.updated_at?.slice(0, 10) ?? '',
    description: repo.description ?? '',
    installed: installedSources.has(repo.full_name.toLowerCase()),
    install_command: `crewboss mod add github:${repo.full_name}`,
  }));
}

export function listMods(config, { lock } = {}) {
  return withModLock(config, lock, (base) => {
    const mods = readData(config.path).mods ?? {};
    return Object.entries(mods).map(([name, entry]) => {
      const dir = path.join(base, name);
      const installed = isFile(path.join(dir, 'crewboss-mod.json'));
      return {
        name,
        source: entry.source ?? null,
        commit: entry.commit?.slice(0, 12) ?? null,
        installed,
        description: installed ? manifestAt(dir).description ?? '' : '',
        enabledTasks: entry.tasks ?? [],
        enabledServices: entry.services ?? [],
        enabledChannels: entry.channels ?? [],
        uiEnabled: entry.ui === true,
      };
    });
  });
}

export function addMod(config, { source, ref, confirm = false }, {
  cwd = config.root, spawn = nodeSpawn, git: injectedGit, lock, env = process.env,
} = {}) {
  const git = injectedGit ?? ((argv, dir) => spawnGit(argv, dir, spawn, { env }));
  return withModLock(config, lock, async (base) => {
    const mods = readData(config.path).mods ?? {};
    const temp = fs.mkdtempSync(path.join(base, '.add-'));
    try {
      await clone(git, source, temp, base, cwd);
      const sha = await head(git, temp, ref);
      await git(['checkout', '--detach', sha], temp);
      const manifest = sourceManifestAt(temp, source, sha);
      if (!NAME_RE.test(manifest.name ?? '')) throw new Error(`invalid manifest name: ${JSON.stringify(manifest.name)}`);
      validateModManifest(temp, manifest.name);
      const name = manifest.name;
      const target = path.join(base, name);
      if (Object.hasOwn(mods, name) || fs.existsSync(target)) throw new Error(`mod ${name} is already installed; use mod update`);
      const review = summary(temp, manifest, sha, source);
      if (!confirm) return { status: 'plan', review };
      await importExportedTeam(config, temp, { dryRun: true });
      fs.renameSync(temp, target);
      try { writeMods(config.path, { ...mods, [name]: { source, commit: sha } }); }
      catch (err) { fs.renameSync(target, temp); throw err; }
      const team = await importExportedTeam(config, target);
      return { status: 'installed', ...review, review, ...(team ? { team: team.team.name } : {}) };
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
}

export function updateMod(config, { name, ref, confirm = false }, {
  spawn = nodeSpawn, git: injectedGit, lock, env = process.env,
} = {}) {
  const git = injectedGit ?? ((argv, dir) => spawnGit(argv, dir, spawn, { env }));
  return withModLock(config, lock, async (base) => {
    const mods = readData(config.path).mods ?? {};
    if (!Object.hasOwn(mods, name)) throw new Error(`mod ${name} is not configured`);
    const dir = path.join(base, name);
    if (!isDir(dir)) throw new Error(`mod ${name} is missing; run crewboss mod install`);
    requireClean(await git(['status', '--porcelain'], dir), name);
    const old = await git(['rev-parse', 'HEAD'], dir);
    if (mods[name].commit && old !== mods[name].commit) {
      throw new Error(`mod ${name} is at ${old}, not its configured commit ${mods[name].commit}; run crewboss mod install first`);
    }
    await git(['fetch', 'origin'], dir);
    const sha = await head(git, dir, ref, { remote: true });
    if (old === sha) return { name, status: 'current', commit: sha };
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
    const review = {
      name,
      source: mods[name].source,
      from: old,
      to: sha,
      commits,
      changes,
      services: (nextManifest.services ?? []).map((service) => ({ name: service.name, description: service.description ?? '', command: service.command, runsCommands: true })),
      channels: (nextManifest.channels ?? []).map((channel) => ({ name: channel.name, description: channel.description ?? '', command: channel.command, runsCommands: true })),
    };
    if (!confirm) return { status: 'plan', review };
    await git(['checkout', '--detach', sha], dir);
    try {
      validateSourceManifest(dir, name, mods[name].source, sha);
      writeMods(config.path, { ...mods, [name]: { ...mods[name], commit: sha } });
    } catch (err) { await git(['checkout', '--detach', old], dir); throw err; }
    return { status: 'updated', ...review, review };
  });
}

export function removeMod(config, { name, confirm = false }, { lock } = {}) {
  return withModLock(config, lock, (base) => {
    const data = readData(config.path);
    const mods = data.mods ?? {};
    if (!Object.hasOwn(mods, name)) throw new Error(`mod ${name} is not configured`);
    if (mods[name].ui === true) throw new Error(`mod ${name} has enabled ui; disable mods.${name}.ui first`);
    if (mods[name].tasks?.length) throw new Error(`mod ${name} has enabled tasks; remove mods.${name}.tasks first`);
    if (mods[name].services?.length) throw new Error(`mod ${name} has enabled services; remove mods.${name}.services first`);
    if (mods[name].channels?.length) throw new Error(`mod ${name} has enabled channels; remove mods.${name}.channels first`);
    if (mods[name].memory === true) throw new Error(`mod ${name} has enabled memory; disable mods.${name}.memory first`);
    const dir = path.join(base, name);
    if (!confirm) {
      return {
        status: 'plan',
        name,
        dir,
        installed: fs.existsSync(dir),
        source: mods[name].source ?? null,
        commit: mods[name].commit ?? null,
      };
    }
    const retired = path.join(base, `.remove-${name}-${process.pid}`);
    if (fs.existsSync(dir)) fs.renameSync(dir, retired);
    try {
      const next = { ...mods };
      delete next[name];
      writeMods(config.path, next);
    } catch (err) {
      if (fs.existsSync(retired)) fs.renameSync(retired, dir);
      throw err;
    }
    fs.rmSync(retired, { recursive: true, force: true });
    return { status: 'removed', name };
  });
}

export function installMods(config, {
  cwd = config.root, spawn = nodeSpawn, git: injectedGit, lock, stderr = process.stderr, env = process.env,
} = {}) {
  const git = injectedGit ?? ((argv, dir) => spawnGit(argv, dir, spawn, { env }));
  return withModLock(config, lock, async (base) => {
    const mods = readData(config.path).mods ?? {};
    const results = [];
    for (const [modName, entry] of Object.entries(mods)) {
      try {
        if (!entry.source || !entry.commit || !SHA.test(entry.commit)) {
          throw new Error(`mod ${modName} needs a source and full pinned commit`);
        }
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
        stderr?.write(`crewboss: error: ${modName}: ${err.message}\n`);
      }
    }
    return results;
  });
}

export function formatAddReview(item) {
  const lines = [
    `Name: ${item.name}`,
    `Description: ${item.description}`,
    `Source: ${item.source}`,
    `Commit: ${item.commit}`,
    `Personas: ${item.personas.join(', ') || 'none'}`,
    'Tasks:',
  ];
  for (const t of item.tasks) {
    const cadence = t.schedule ?? (t.every_minutes ? `every ${t.every_minutes}m` : 'adaptive');
    lines.push(`  ${t.name}: ${cadence} (${t.mode}, member ${t.member})${t.collect ? `\n    runs commands: ${t.collect}` : ''}`);
  }
  lines.push('Services:');
  for (const service of item.services) lines.push(`  ${service.name}: ${service.description}\n    runs commands: ${JSON.stringify(service.command)}`);
  lines.push('Channels:');
  for (const channel of item.channels) lines.push(`  ${channel.name}: ${channel.description}\n    runs commands: ${JSON.stringify(channel.command)}`);
  lines.push(`UI: ${item.ui ?? 'none'}`);
  return `${lines.join('\n')}\n`;
}

export function formatUpdateReview(review) {
  const { name, from, to, commits, changes } = review;
  const lines = [
    `Update ${name}: ${from} -> ${to}`,
    ...(commits ? [commits] : []),
    `Personas: +${changes.personas.added.join(', ')} -${changes.personas.removed.join(', ')}`,
    `Tasks: +${changes.tasks.added.join(', ')} -${changes.tasks.removed.join(', ')}`,
    `Services: +${changes.services.added.join(', ')} -${changes.services.removed.join(', ')}`,
    ...review.services.map((service) => `  ${service.name}: runs commands: ${JSON.stringify(service.command)}`),
    `Channels: +${changes.channels.added.join(', ')} -${changes.channels.removed.join(', ')}`,
    ...review.channels.map((channel) => `  ${channel.name}: runs commands: ${JSON.stringify(channel.command)}`),
    ...changes.changedServices.map((service) => `Changed service ${service.name}: ${JSON.stringify(service.from)} -> ${JSON.stringify(service.to)} (runs commands)`),
    ...changes.changedChannels.map((channel) => `Changed channel ${channel.name}: ${JSON.stringify(channel.from)} -> ${JSON.stringify(channel.to)} (runs commands)`),
    ...changes.changedCollect.map((item) => `Changed collect ${item.name}: ${item.from ?? '(none)'} -> ${item.to ?? '(none)'} (runs commands)`),
  ];
  return `${lines.join('\n')}\n`;
}
