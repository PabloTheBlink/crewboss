/** Create a working personal assistant workspace in one command. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { validateUserName } from './auth.js';
import { loadConfig, loadTiers, validModel } from './config.js';
import { findBinary, isDir, isFile } from './fsutil.js';
import { addMod as defaultAddMod } from './mods.js';
import { validateTeam } from './recurring.js';
import { manageSchedules } from './schedule.js';
import { openStore } from './store.js';

export const INSTALL_LINKS = {
  claude: 'https://docs.anthropic.com/en/docs/claude-code',
  codex: 'https://github.com/openai/codex',
  opencode: 'https://opencode.ai/docs/',
  agy: 'https://www.npmjs.com/package/agy',
};

export const DEFAULT_TEAM_NAME = 'Assistant';
export const DEFAULT_TEAM_GOAL = 'Help the user answer questions, plan work, remember preferences, and delegate coding tasks.';

export const ASSISTANT_PERSONA = `---
name: assistant
size: medium
skills:
  - remember
dir: .
---
You are a general personal assistant. Answer questions clearly, help plan and track work,
remember the user's preferences and standing rules as durable memory notes, and delegate
coding or repository changes to the \`dev\` agent when needed.
`;

export const DEV_PERSONA = `---
name: dev
size: medium
dir: .
---
You are a careful developer. Make small, focused changes, run the existing tests,
and list the tests you ran in your final answer. Do not commit.
`;

export const REMEMBER_SKILL = `---
name: remember
description: Save durable user preferences, standing rules, and approvals in memory so they persist across future rounds.
---
# Durable rules and memory

When the user gives a standing rule, preference, approval, or refusal, store it as a durable
note starting with one of these prefixes:

- \`RULE:\` a standing rule to follow in future rounds
- \`PREFERENCE:\` a user preference for style, cadence, or priorities
- \`APPROVED:\` explicit permission granted for a sensitive action
- \`DENIED:\` an explicit refusal so you do not ask again

Include durable notes in your JSON report \`memory\` list or save them with
\`crewboss memory add "<PREFIX>: <text>" --scope <scope>\` (\`global\` for shared facts,
or \`team:<id>\` / \`member:<id>\` for team-specific preferences). Durable notes are always
injected into future prompts even when regular memory reaches its byte limit.
`;

const MODEL_TIMEOUT_MS = 2000;
const MODEL_OUTPUT_LIMIT = 64 * 1024;
const IGNORE_LINES = /^(?:(?:available\s+)?models?(?:\s+id)?\s*:?|no\s+models?\b.*)$/i;
const IGNORED_ENV_VARS = new Set([
  'CREWBOSS_CONFIG', 'CREWBOSS_MOD_DIR', 'CREWBOSS_CHANNEL', 'CREWBOSS_RUN_ID', 'CREWBOSS_NOTIFY',
  'CREWBOSS_MCP_USER', 'CREWBOSS_MCP_TOKEN', 'CREWBOSS_TEMPORARY_CODEX_HOME',
  'PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'PWD', 'LANG', 'NODE_ENV', 'GITHUB_TOKEN',
]);

function codexModel(file, io) {
  let source;
  try {
    source = io.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // Only the top-level model applies.
    const match = line.match(/^\s*model\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/);
    if (!match) continue;
    try {
      const model = match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1);
      return validModel(model) ? model : null;
    } catch {
      return null;
    }
  }
  return null;
}

function firstModel(output, { preferFree = false } = {}) {
  let first = null;
  for (const raw of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[-*•]|\d+[.)])\s*/, '');
    if (!line || IGNORE_LINES.test(line)) continue;
    const model = line.split(/\s+/)[0];
    if (/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) && validModel(model)) {
      if (preferFree && model.endsWith('-free')) return model;
      first ??= model;
    }
  }
  return first;
}

function listedModel(binary, { spawn, clock, cwd, env, preferFree = false }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, ['models'], { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve(null);
      return;
    }
    let output = '';
    let done = false;
    let timer;
    const finish = (model) => {
      if (done) return;
      done = true;
      clock.clearTimeout(timer);
      resolve(model);
    };
    child.stdout.on('data', (chunk) => { output = (output + chunk).slice(0, MODEL_OUTPUT_LIMIT); });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? firstModel(output, { preferFree }) : null));
    timer = clock.setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, MODEL_TIMEOUT_MS);
  });
}

function appendIgnores(file, io, logsIgnore = 'logs/crewboss/') {
  const wanted = ['.crewboss/', ...(logsIgnore ? [logsIgnore] : [])];
  const old = io.existsSync(file) ? io.readFileSync(file, 'utf8') : '';
  const existing = new Set(old.split(/\r?\n/).map((line) => line.trim()));
  const missing = wanted.filter((line) => !existing.has(line));
  if (!missing.length) return false;
  io.writeFileSync(file, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`, 'utf8');
  return true;
}

function writeAtomic(file, content, io) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    io.writeFileSync(tmp, content, 'utf8');
    io.renameSync(tmp, file);
  } finally {
    io.rmSync(tmp, { force: true });
  }
}

function defaultUserName(env) {
  let raw = (typeof env?.USER === 'string' && env.USER.trim())
    || (typeof env?.LOGNAME === 'string' && env.LOGNAME.trim())
    || (typeof env?.USERNAME === 'string' && env.USERNAME.trim())
    || '';
  if (!raw) {
    try { raw = os.userInfo().username ?? ''; }
    catch { raw = ''; }
  }
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._@-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 80);
  if (cleaned) {
    try { return validateUserName(cleaned); }
    catch { /* fall back to owner */ }
  }
  return 'owner';
}

function panelBaseUrl(server) {
  if (server.public_url) return server.public_url.replace(/\/+$/, '');
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  return `http://${host}:${server.port}`;
}

/** Extract environment variable names referenced by a mod's README (no hard-coded channel names). */
export function extractReadmeEnvVars(modDir, io = fs) {
  if (!modDir || !io.existsSync(modDir)) return [];
  let entries;
  try { entries = io.readdirSync(modDir); }
  catch { return []; }
  const readme = entries.find((entry) => /^readme(?:\.(?:md|txt))?$/i.test(entry));
  if (!readme) return [];
  let text;
  try { text = io.readFileSync(path.join(modDir, readme), 'utf8'); }
  catch { return []; }

  const found = [];
  const add = (name) => {
    if (!name || IGNORED_ENV_VARS.has(name) || found.includes(name)) return;
    found.push(name);
  };
  for (const match of text.matchAll(/(?:export\s+|\$\{?|\b)([A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g)) {
    add(match[1]);
  }
  for (const match of text.matchAll(/(?:export\s+|\$\{?)([A-Z][A-Z0-9_]{2,})(?:\}?|\s*=)/g)) {
    add(match[1]);
  }
  for (const match of text.matchAll(/(?:^|[\s`"'])([A-Z][A-Z0-9_]{2,})=/gm)) {
    add(match[1]);
  }
  return found;
}

function createLineReader(stdin) {
  let buffer = '';
  let ended = false;
  const lines = [];
  const waiters = [];

  const flush = () => {
    while (waiters.length && (lines.length || ended)) {
      const resolve = waiters.shift();
      resolve(lines.length ? lines.shift() : null);
    }
  };
  const onData = (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx;
    while ((idx = buffer.search(/\r?\n/)) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + (buffer[idx] === '\r' && buffer[idx + 1] === '\n' ? 2 : 1));
      lines.push(line);
    }
    flush();
  };
  const onEnd = () => {
    if (buffer.length) {
      lines.push(buffer);
      buffer = '';
    }
    ended = true;
    flush();
  };
  stdin.on('data', onData);
  stdin.once('end', onEnd);
  stdin.once('close', onEnd);
  stdin.resume?.();

  return {
    nextLine() {
      if (lines.length) return Promise.resolve(lines.shift());
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      stdin.off?.('data', onData);
      stdin.off?.('end', onEnd);
      stdin.off?.('close', onEnd);
      stdin.pause?.();
    },
  };
}

async function runInteractivePrompts({ team, goal, user, channel, install }, { stdin, stderr }) {
  const reader = createLineReader(stdin);
  const ask = async (label, fallback) => {
    stderr.write(label);
    const answer = await reader.nextLine();
    if (answer === null) return fallback;
    const trimmed = answer.trim();
    return trimmed === '' ? fallback : trimmed;
  };
  try {
    const nextTeam = await ask(`Team name [${team}]: `, team);
    const nextGoal = await ask(`Team goal [${goal}]: `, goal);
    const nextUser = await ask(`Owner user name [${user}]: `, user);
    const nextChannel = await ask(`Channel mod source (optional, leave empty to skip)${channel ? ` [${channel}]` : ''}: `, channel ?? '');
    const installHint = install ? 'Y/n' : 'y/N';
    const installAnswer = await ask(`Install background service? [${installHint}]: `, install ? 'y' : 'n');
    const nextInstall = /^y(?:es)?$/i.test(installAnswer);
    return {
      team: nextTeam,
      goal: nextGoal,
      user: nextUser,
      channel: nextChannel || null,
      install: nextInstall,
    };
  } finally {
    reader.close();
  }
}

export async function initWorkspace({
  dir,
  team,
  goal,
  user,
  channel = null,
  install = false,
  interactive = false,
  force = false,
  json = false,
} = {}, {
  cwd = process.cwd(),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fs: io = fs,
  which = (name) => findBinary(name, env),
  spawn = nodeSpawn,
  clock = { setTimeout, clearTimeout },
  codexConfigPath = path.join(env.HOME ?? os.homedir(), '.codex/config.toml'),
  git = undefined,
  lock = undefined,
  addMod = defaultAddMod,
  installService = undefined,
  platform = undefined,
  unitDir = undefined,
  systemctl = undefined,
  agentsDir = undefined,
  launchctl = undefined,
  uid = undefined,
} = {}) {
  const root = path.resolve(cwd, dir ?? '.');
  const configPath = path.join(root, 'crewboss.json');
  if (io.existsSync(configPath) && !force) {
    stderr.write(`crewboss: error: already exists: ${configPath}; use --force to overwrite\n`);
    return 1;
  }

  let teamName = team ?? DEFAULT_TEAM_NAME;
  let teamGoal = goal ?? DEFAULT_TEAM_GOAL;
  let userName = user ?? defaultUserName(env);
  let channelSource = channel ?? null;
  let doInstall = Boolean(install);

  if (interactive) {
    if (!stdin?.isTTY) {
      stderr.write('crewboss: error: --interactive requires a TTY; pass flags instead\n');
      return 1;
    }
    const answers = await runInteractivePrompts(
      { team: teamName, goal: teamGoal, user: userName, channel: channelSource, install: doInstall },
      { stdin, stderr },
    );
    teamName = answers.team;
    teamGoal = answers.goal;
    userName = answers.user;
    channelSource = answers.channel;
    doInstall = answers.install;
  }

  try {
    validateTeam({ name: teamName, goal: teamGoal });
    validateUserName(userName);
  } catch (err) {
    stderr.write(`crewboss: error: ${err.message}\n`);
    return 1;
  }

  const tools = [];
  for (const tool of ['claude', 'codex', 'opencode', 'agy']) {
    const binary = which(tool);
    if (!binary) continue;
    let model = null;
    if (tool === 'claude') model = 'haiku / sonnet / opus';
    else if (tool === 'codex') model = codexModel(codexConfigPath, io);
    else model = await listedModel(binary, { spawn, clock, cwd, env, preferFree: tool === 'opencode' });
    tools.push({ tool, model, ...(model ? {} : { note: `found ${tool} but no model configured; add it to crewboss.json by hand` }) });
  }

  const tiers = { small: [], medium: [], large: [] };
  const has = (tool) => tools.find((entry) => entry.tool === tool)?.model;
  const openModel = has('opencode');
  const openCandidate = openModel ? { tool: 'opencode', model: openModel, ...(!openModel.endsWith('-free') ? { paid: true } : {}) } : null;
  if (openCandidate && !openCandidate.paid) tiers.small.push(openCandidate);
  if (has('claude')) {
    tiers.small.push({ tool: 'claude', model: 'haiku' });
    tiers.medium.push({ tool: 'claude', model: 'sonnet' });
    tiers.large.push({ tool: 'claude', model: 'opus', paid: true });
  }
  if (has('codex')) {
    tiers.medium.push({ tool: 'codex', model: has('codex') });
    tiers.large.push({ tool: 'codex', model: has('codex') });
  }
  if (has('agy')) {
    const candidate = { tool: 'agy', model: has('agy') };
    tiers.small.push(candidate);
    tiers.medium.push(candidate);
  }
  if (openCandidate) {
    if (openCandidate.paid) tiers.small.push(openCandidate);
    tiers.medium.push(openCandidate);
  }
  if (!Object.values(tiers).some((candidates) => candidates.length)) {
    stderr.write(`crewboss: error: no usable agent model found. Install and configure one of: ${Object.entries(INSTALL_LINKS).map(([tool, url]) => `${tool} (${url})`).join(', ')}\n`);
    for (const entry of tools) if (entry.note) stderr.write(`${entry.note}\n`);
    return 1;
  }
  loadTiers(tiers);

  const serverDefaults = { host: '127.0.0.1', port: 4317, public_url: null };
  io.mkdirSync(path.join(root, 'agents'), { recursive: true });
  io.mkdirSync(path.join(root, 'skills', 'remember'), { recursive: true });

  const written = [];
  const skipped = [];
  const writeStarter = (relPath, content, alwaysWrite = false) => {
    const full = path.join(root, relPath);
    if (!alwaysWrite && !force && io.existsSync(full)) {
      skipped.push(relPath);
      return;
    }
    io.writeFileSync(full, content, 'utf8');
    written.push(relPath);
  };

  writeStarter(
    'crewboss.json',
    `${JSON.stringify({ tiers, server: serverDefaults, skills_dir: 'skills' }, null, 2)}\n`,
    true,
  );
  writeStarter('agents/assistant.md', ASSISTANT_PERSONA);
  writeStarter('agents/dev.md', DEV_PERSONA);
  writeStarter('skills/remember/SKILL.md', REMEMBER_SKILL);

  let config = loadConfig(configPath);
  io.mkdirSync(config.logsDir, { recursive: true });

  const relLogs = path.relative(root, config.logsDir);
  const logsIgnore = relLogs && !relLogs.startsWith('..') && !path.isAbsolute(relLogs)
    ? `${relLogs.split(path.sep).join('/')}/`
    : null;
  if (appendIgnores(path.join(root, '.gitignore'), io, logsIgnore)) written.push('.gitignore');
  else skipped.push('.gitignore');

  const panelUrl = panelBaseUrl(config.server);

  // Create the default team (with assistant lead) and initial owner user without touching existing data.
  let teamSummary;
  let userSummary;
  let identityUser = userName;
  const db = openStore(root);
  try {
    let teamRow = db.getTeam(teamName);
    let teamCreated = false;
    if (!teamRow) {
      let leadName = teamName;
      if (db.getMember(leadName)) {
        leadName = `${teamName} Lead`;
        let n = 2;
        while (db.getMember(leadName)) leadName = `${teamName} Lead ${n++}`;
      }
      teamRow = db.createTeam({ name: teamName, goal: teamGoal, lead: leadName, lead_role: 'assistant' });
      teamCreated = true;
    }
    teamSummary = {
      id: teamRow.id,
      name: teamRow.name,
      lead: teamRow.lead?.name ?? null,
      role: teamRow.lead?.role ?? null,
      goal: teamRow.goal,
      created: teamCreated,
    };

    const existingUsers = db.countUsers();
    if (existingUsers === 0) {
      const created = db.createUser({ name: userName, role: 'owner' });
      const loginUrl = `${panelUrl}/?token=${encodeURIComponent(created.token)}`;
      userSummary = {
        name: created.name,
        role: created.role,
        created: true,
        token: created.token,
        login_url: loginUrl,
      };
      identityUser = created.name;
    } else {
      const users = db.listUsers();
      identityUser = users.find((u) => u.role === 'owner')?.name ?? users[0]?.name ?? userName;
      userSummary = {
        created: false,
        skipped: true,
        existing_count: existingUsers,
      };
    }
  } finally {
    db.close();
  }

  // Optional --channel: install mod (confirmed), activate its channels, extract README env vars.
  let channelSummary = null;
  if (channelSource) {
    const added = await addMod(config, { source: channelSource, confirm: true }, {
      cwd, spawn, git, lock, env,
    });
    const declaredChannels = (added.channels ?? []).map((c) => (typeof c === 'string' ? c : c.name)).filter(Boolean);
    if (!declaredChannels.length) {
      stderr.write(`crewboss: error: mod '${added.name}' declares no channels in crewboss-mod.json\n`);
      return 1;
    }
    const rawConfig = JSON.parse(io.readFileSync(configPath, 'utf8'));
    rawConfig.mods = rawConfig.mods ?? {};
    rawConfig.mods[added.name] = {
      ...(rawConfig.mods[added.name] ?? {}),
      ...(added.source ? { source: added.source } : {}),
      ...(added.commit ? { commit: added.commit } : {}),
      channels: declaredChannels,
    };
    writeAtomic(configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, io);

    const modDir = added.dir ?? path.join(root, '.crewboss', 'mods', added.name);
    const modExistsOnDisk = isDir(modDir) && isFile(path.join(modDir, 'crewboss-mod.json'));
    config = loadConfig(configPath, { skipMods: !modExistsOnDisk });

    const activatedChannels = declaredChannels.map((ch) => `${added.name}-${ch}`);
    const identityCommands = activatedChannels.map(
      (ch) => `crewboss user identity-add ${identityUser} ${ch}:<id>`,
    );
    const envVars = extractReadmeEnvVars(modDir, io);
    channelSummary = {
      mod: added.name,
      source: added.source ?? channelSource,
      commit: added.commit ?? null,
      channels: activatedChannels,
      identity_commands: identityCommands,
      env_vars: envVars,
    };
  }

  // Optional --install: install the background service.
  let serviceSummary = null;
  if (doInstall) {
    const installOpts = { platform, unitDir, systemctl, agentsDir, launchctl, uid };
    serviceSummary = installService
      ? await installService(config, installOpts)
      : manageSchedules(config, { uninstall: false, ...installOpts });
  }

  if (json) {
    stdout.write(`${JSON.stringify({
      root,
      config_path: configPath,
      written,
      skipped,
      tools,
      tiers,
      team: teamSummary,
      user: userSummary,
      panel_url: panelUrl,
      channel: channelSummary,
      service: serviceSummary,
    })}\n`);
    return 0;
  }

  stdout.write(`Created workspace in ${root}\n`);
  stdout.write(`Files written: ${written.join(', ')}\n`);
  for (const entry of tools) stdout.write(entry.model ? `${entry.tool}: ${entry.model}\n` : `${entry.note}\n`);
  stdout.write(`Team: ${teamSummary.name} (lead: ${teamSummary.lead}, role: ${teamSummary.role ?? 'none'})${teamSummary.created ? '' : ' [existing]'}\n`);
  if (userSummary.created) {
    stdout.write(`User: ${userSummary.name} (${userSummary.role})\n`);
    stdout.write(`Token (shown once — save it now): ${userSummary.token}\n`);
    stdout.write(`Panel login URL: ${userSummary.login_url}\n`);
  } else {
    stdout.write(`Users: skipped (${userSummary.existing_count} existing user(s) kept)\n`);
  }
  if (channelSummary) {
    stdout.write(`Channel mod: ${channelSummary.mod} (activated: ${channelSummary.channels.join(', ')})\n`);
    stdout.write('Map your identity in each channel:\n');
    for (const cmd of channelSummary.identity_commands) stdout.write(`  ${cmd}\n`);
    if (channelSummary.env_vars.length) {
      stdout.write(`Environment variables requested by ${channelSummary.mod} README: ${channelSummary.env_vars.join(', ')}\n`);
    }
  }
  if (serviceSummary) {
    for (const name of serviceSummary.removed ?? []) stdout.write(`removed ${config.unitPrefix}${name} (${serviceSummary.scheduler})\n`);
    for (const name of serviceSummary.installed ?? []) stdout.write(`installed ${config.unitPrefix}${name} (${serviceSummary.scheduler})\n`);
  }
  stdout.write('What now:\n');
  if (serviceSummary) {
    stdout.write(`  1. Open the panel: ${userSummary.login_url ?? panelUrl}\n`);
  } else {
    stdout.write(`  1. Run \`crewboss serve\` (or \`crewboss install\`) and open ${userSummary.login_url ?? panelUrl}\n`);
  }
  stdout.write(`  2. Talk to ${teamSummary.name} in Conversation (or run \`crewboss team say "${teamSummary.name}" "Hello"\`)\n`);
  if (channelSummary) {
    stdout.write('  3. Set the channel environment variables and map your channel identity above\n');
  } else {
    stdout.write('  3. Add a channel mod with `crewboss mod add <git-url>`\n');
  }
  return 0;
}
