/** Create a usable workspace from agent CLIs already installed on this machine. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadTiers, validModel } from './config.js';
import { findBinary } from './fsutil.js';

export const INSTALL_LINKS = {
  claude: 'https://docs.anthropic.com/en/docs/claude-code',
  codex: 'https://github.com/openai/codex',
  opencode: 'https://opencode.ai/docs/',
  agy: 'https://www.npmjs.com/package/agy',
};

export const DEV_PERSONA = `---
name: dev
size: medium
dir: .
---
You are a careful developer. Make small, focused changes, run the existing tests,
and list the tests you ran in your final answer. Do not commit.
`;

const MODEL_TIMEOUT_MS = 2000;
const MODEL_OUTPUT_LIMIT = 64 * 1024;
const IGNORE_LINES = /^(?:(?:available\s+)?models?(?:\s+id)?\s*:?|no\s+models?\b.*)$/i;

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

function appendIgnores(file, io) {
  const wanted = ['.crewboss/', 'logs/crewboss/'];
  const old = io.existsSync(file) ? io.readFileSync(file, 'utf8') : '';
  const existing = new Set(old.split(/\r?\n/).map((line) => line.trim()));
  const missing = wanted.filter((line) => !existing.has(line));
  if (!missing.length) return false;
  io.writeFileSync(file, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`, 'utf8');
  return true;
}

export async function initWorkspace({ dir, force = false, json = false }, {
  cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr,
  fs: io = fs, which = (name) => findBinary(name, env), spawn = nodeSpawn,
  clock = { setTimeout, clearTimeout }, codexConfigPath = path.join(env.HOME ?? os.homedir(), '.codex/config.toml'),
} = {}) {
  const root = path.resolve(cwd, dir ?? '.');
  const configPath = path.join(root, 'crewboss.json');
  const personaPath = path.join(root, 'agents/dev.md');
  const ignorePath = path.join(root, '.gitignore');
  const conflicts = [configPath, personaPath].filter((file) => io.existsSync(file));
  if (conflicts.length && !force) {
    stderr.write(`crewboss: error: already exists: ${conflicts.join(', ')}; use --force to overwrite\n`);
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
  io.mkdirSync(path.join(root, 'agents'), { recursive: true });
  io.writeFileSync(configPath, JSON.stringify({ tiers, server: { host: '127.0.0.1', port: 4317, public_url: null } }, null, 2) + '\n', 'utf8');
  io.writeFileSync(personaPath, DEV_PERSONA, 'utf8');
  const written = ['crewboss.json', 'agents/dev.md'];
  const skipped = [];
  if (appendIgnores(ignorePath, io)) written.push('.gitignore');
  else skipped.push('.gitignore');
  if (json) stdout.write(JSON.stringify({ written, skipped, tools, tiers }) + '\n');
  else {
    stdout.write(`Created workspace in ${root}\nFiles written: ${written.join(', ')}\n`);
    for (const entry of tools) stdout.write(entry.model ? `${entry.tool}: ${entry.model}\n` : `${entry.note}\n`);
    stdout.write('Next:\n  crewboss agent dev "..." --dry-run\n  crewboss agent dev "..."\n  crewboss serve\n');
  }
  return 0;
}
