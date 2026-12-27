/** Read-only workspace and serve health checks for `crewboss doctor`. */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig, TIER_SIZES, validateModManifest } from './config.js';
import { parseFrontMatter } from './frontmatter.js';
import { findBinaryAsync, isDir, isFile } from './fsutil.js';
import { defaultLaunchAgentsDir } from './launchd.js';
import { spawnGit } from './mods.js';
import { personaSources } from './personas.js';
import { loadConfiguredSkill } from './skills.js';
import { LATEST_SCHEMA_VERSION, storePath } from './store.js';
import { BIN_PATH, defaultUnitDir, unitName } from './units.js';

export const SERVE_HEALTHY_MAX_AGE_MS = 180_000;
export const STALE_PAUSE_THRESHOLD_MS = 3 * 60 * 60 * 1000;

function result(check, ok, detail, fix = null) {
  return { check, ok: Boolean(ok), detail, fix: ok ? null : fix };
}

function unescapeSystemd(value) {
  return value.replaceAll('%%', '%');
}

function parseSystemdArgs(line) {
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let escape = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escape) { current += ch; escape = false; continue; }
    if (inQuotes) {
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inQuotes = false; continue; }
      current += ch;
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(unescapeSystemd(current)); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(unescapeSystemd(current));
  return tokens;
}

function unescapeXml(value) {
  return value.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
}

function checkServiceUnit(config, { platform, unitDir, agentsDir, binPath }) {
  const label = unitName(config, 'serve');
  if (platform === 'linux') {
    const file = path.join(unitDir ?? defaultUnitDir(), `${label}.service`);
    if (!isFile(file)) {
      return result('service', false, `systemd unit not found: ${file}`, 'Run `crewboss install`.');
    }
    const content = fs.readFileSync(file, 'utf8');
    const execLine = content.split(/\r?\n/).find((line) => line.startsWith('ExecStart='))?.slice('ExecStart='.length) ?? '';
    const args = parseSystemdArgs(execLine);
    const configIdx = args.indexOf('--config');
    const unitConfig = configIdx >= 0 ? args[configIdx + 1] : null;
    const hasBin = args.includes(binPath);
    const hasConfig = unitConfig === config.path;
    const hasServe = args.at(-1) === 'serve';
    const mismatches = [];
    if (!hasBin) mismatches.push(`binary path does not match ${binPath}`);
    if (!hasConfig) mismatches.push(`config path (${unitConfig ?? 'missing'}) does not match ${config.path}`);
    if (!hasServe) mismatches.push('ExecStart does not invoke serve');
    if (mismatches.length) {
      return result('service', false, `${file}: ${mismatches.join('; ')}`, 'Run `crewboss install` to update the unit.');
    }
    return result('service', true, `systemd unit matches (${file})`);
  }
  if (platform === 'darwin') {
    const file = path.join(agentsDir ?? defaultLaunchAgentsDir(), `${label}.plist`);
    if (!isFile(file)) {
      return result('service', false, `LaunchAgent plist not found: ${file}`, 'Run `crewboss install`.');
    }
    const content = fs.readFileSync(file, 'utf8');
    const arrayMatch = content.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
    const args = arrayMatch
      ? [...arrayMatch[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1]))
      : [];
    const configIdx = args.indexOf('--config');
    const plistConfig = configIdx >= 0 ? args[configIdx + 1] : null;
    const hasBin = args.includes(binPath);
    const hasConfig = plistConfig === config.path;
    const hasServe = args.at(-1) === 'serve';
    const mismatches = [];
    if (!hasBin) mismatches.push(`binary path does not match ${binPath}`);
    if (!hasConfig) mismatches.push(`config path (${plistConfig ?? 'missing'}) does not match ${config.path}`);
    if (!hasServe) mismatches.push('ProgramArguments does not invoke serve');
    if (mismatches.length) {
      return result('service', false, `${file}: ${mismatches.join('; ')}`, 'Run `crewboss install` to update the LaunchAgent.');
    }
    return result('service', true, `LaunchAgent plist matches (${file})`);
  }
  return result('service', true, `no built-in service manager on ${platform}`);
}

async function checkRunners(config, { which, env }) {
  const tools = [...new Set(TIER_SIZES.flatMap((size) => (config.tiers[size] ?? []).map((c) => c.tool)))].sort();
  if (!tools.length) return result('runners', true, 'no tier candidates configured');
  const resolved = await Promise.all(tools.map(async (tool) => [tool, await which(tool, env)]));
  const missing = resolved.filter(([, bin]) => !bin).map(([tool]) => tool);
  if (missing.length) {
    return result(
      'runners',
      false,
      `missing runner CLI(s) on PATH: ${missing.join(', ')}`,
      `Install ${missing.join(', ')} on PATH or update tiers in crewboss.json.`,
    );
  }
  return result('runners', true, `all ${tools.length} runner CLI(s) found: ${tools.join(', ')}`);
}

async function checkMods(config, { git }) {
  let rawMods;
  try { rawMods = JSON.parse(fs.readFileSync(config.path, 'utf8')).mods ?? {}; }
  catch (err) { return result('mods', false, `could not read mods from config: ${err.message}`, 'Fix crewboss.json.'); }
  const entries = Object.entries(rawMods);
  if (!entries.length) return result('mods', true, 'no mods configured');
  const base = path.join(config.root, '.crewboss', 'mods');
  const problems = [];
  for (const [name, entry] of entries) {
    const dir = path.join(base, name);
    if (!isDir(dir) || !isFile(path.join(dir, 'crewboss-mod.json'))) {
      problems.push(`${name}: not installed`);
      continue;
    }
    try { validateModManifest(dir, name); }
    catch (err) { problems.push(`${name}: ${err.message}`); continue; }
    if (entry.commit) {
      try {
        const current = await git(['rev-parse', 'HEAD'], dir);
        if (current !== entry.commit) {
          problems.push(`${name}: at ${current.slice(0, 12)}, expected ${entry.commit.slice(0, 12)}`);
        }
      } catch (err) {
        problems.push(`${name}: ${err.message}`);
      }
    }
  }
  if (problems.length) {
    return result('mods', false, problems.join('; '), 'Run `crewboss mod install`.');
  }
  return result('mods', true, `${entries.length} mod(s) present at pinned commits`);
}

function loadBestEffortMods(config) {
  try {
    return loadConfig(config.path);
  } catch {
    let rawMods = {};
    try { rawMods = JSON.parse(fs.readFileSync(config.path, 'utf8')).mods ?? {}; }
    catch { return config; }
    const mods = {};
    const base = path.join(config.root, '.crewboss', 'mods');
    for (const name of Object.keys(rawMods)) {
      const dir = path.join(base, name);
      if (!isDir(dir) || !isFile(path.join(dir, 'crewboss-mod.json'))) continue;
      try {
        const { manifest, personasDir, skillsDir, uiDir, declared, declaredServices, declaredChannels } = validateModManifest(dir, name);
        mods[name] = {
          name, dir, description: manifest.description ?? '', personasDir, skillsDir, uiDir,
          tasks: declared, services: declaredServices, channels: declaredChannels,
        };
      } catch { /* reported by checkMods */ }
    }
    return { ...config, mods };
  }
}

function checkSkills(config) {
  const fullConfig = loadBestEffortMods(config);
  const sources = personaSources(fullConfig);
  const problems = [];
  let referenced = 0;
  let personasWithSkills = 0;
  for (const s of sources) {
    const label = s.mod ? `${s.mod}/${s.name}` : s.name;
    let metadata;
    try { ({ metadata } = parseFrontMatter(fs.readFileSync(path.join(s.dir, `${s.name}.md`), 'utf8'))); }
    catch { continue; }
    if (metadata.skills === undefined) continue;
    if (!Array.isArray(metadata.skills)) {
      problems.push(`${label}: front matter skills must be a list`);
      continue;
    }
    if (metadata.skills.length) personasWithSkills += 1;
    for (const rawSkill of metadata.skills) {
      referenced += 1;
      if (typeof rawSkill !== 'string' || !rawSkill.trim()) {
        problems.push(`${label}: invalid skill name ${JSON.stringify(rawSkill)}`);
        continue;
      }
      try { loadConfiguredSkill(fullConfig, rawSkill.trim()); }
      catch (err) { problems.push(`${label} (${rawSkill}): ${err.message}`); }
    }
  }
  if (problems.length) {
    return result('skills', false, problems.join('; '), 'Fix the skill references or SKILL.md files in skills_dir or installed mods.');
  }
  return result(
    'skills',
    true,
    referenced ? `${referenced} skill reference(s) valid across ${personasWithSkills} persona(s)` : 'no skills referenced by personas',
  );
}

function inspectStoreReadOnly(config, store) {
  if (store?.db) {
    return { db: store.db, close: () => {}, missing: false, openError: null };
  }
  const file = storePath(config.root);
  if (!isFile(file)) {
    return { db: null, close: () => {}, missing: true, openError: null, file };
  }
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return { db, close: () => db.close(), missing: false, openError: null, file };
  } catch (err) {
    try { db?.close(); } catch { /* ignore */ }
    return { db: null, close: () => {}, missing: false, openError: err.message, file };
  }
}

function readMetaRaw(db, key) {
  try {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  } catch {
    return undefined;
  }
}

function checkStoreAndServe(config, { store, serveStatus, nowMs }) {
  const handle = inspectStoreReadOnly(config, store);
  try {
    let integrityCheck;
    let schemaCheck;
    let snapshotRaw = null;

    if (handle.missing) {
      integrityCheck = result('store_integrity', false, `store not found: ${handle.file}`, 'Run `crewboss serve` or any store command to initialize the store.');
      schemaCheck = result('schema_version', false, `store not found: ${handle.file}`, 'Run `crewboss serve` or any store command to initialize the store.');
    } else if (handle.openError) {
      integrityCheck = result('store_integrity', false, `cannot open store: ${handle.openError}`, 'Inspect or restore the SQLite database.');
      schemaCheck = result('schema_version', false, `cannot open store: ${handle.openError}`, 'Inspect or restore the SQLite database.');
    } else {
      try {
        const rows = handle.db.prepare('PRAGMA integrity_check').all();
        const messages = rows.map((row) => Object.values(row)[0]);
        if (messages.length === 1 && messages[0] === 'ok') {
          integrityCheck = result('store_integrity', true, 'ok');
        } else {
          integrityCheck = result('store_integrity', false, messages.join('; '), 'Inspect or restore the SQLite database from backup.');
        }
      } catch (err) {
        integrityCheck = result('store_integrity', false, err.message, 'Inspect or restore the SQLite database from backup.');
      }

      const rawVersion = readMetaRaw(handle.db, 'schema_version');
      const current = rawVersion === undefined ? null : Number(rawVersion);
      if (current === LATEST_SCHEMA_VERSION) {
        schemaCheck = result('schema_version', true, `v${current} (current)`);
      } else if (current === null || !Number.isInteger(current)) {
        schemaCheck = result('schema_version', false, 'schema_version missing from meta table', 'Run `crewboss serve` or a CLI command to initialize/migrate the store.');
      } else if (current < LATEST_SCHEMA_VERSION) {
        schemaCheck = result('schema_version', false, `v${current}, expected v${LATEST_SCHEMA_VERSION}`, 'Restart `crewboss serve` or run a CLI command to apply pending migrations.');
      } else {
        schemaCheck = result('schema_version', false, `v${current} is newer than supported v${LATEST_SCHEMA_VERSION}`, 'Upgrade crewboss.');
      }

      snapshotRaw = readMetaRaw(handle.db, 'serve_status') ?? null;
    }

    let serveCheck;
    const live = serveStatus?.() ?? null;
    let snap = live;
    if (!snap && snapshotRaw) {
      try { snap = JSON.parse(snapshotRaw); }
      catch { snap = null; }
    }
    if (live) {
      serveCheck = result('serve', true, 'serve is running in this process');
    } else if (!snap?.updated_at) {
      serveCheck = result('serve', false, 'no serve status snapshot found', 'Start `crewboss serve` or run `crewboss install`.');
    } else {
      const updatedMs = Date.parse(snap.updated_at);
      if (Number.isNaN(updatedMs)) {
        serveCheck = result('serve', false, 'serve status snapshot has invalid timestamp', 'Restart `crewboss serve`.');
      } else {
        const ageMs = Math.max(0, nowMs - updatedMs);
        const ageSec = Math.round(ageMs / 1000);
        if (ageMs <= SERVE_HEALTHY_MAX_AGE_MS) {
          serveCheck = result('serve', true, `healthy (snapshot ${ageSec}s old)`);
        } else {
          serveCheck = result('serve', false, `serve snapshot is stale (${ageSec}s old)`, 'Check `crewboss serve` logs and restart the service.');
        }
      }
    }

    return { serveCheck, integrityCheck, schemaCheck };
  } finally {
    handle.close();
  }
}

function checkLogsDir(config, { checkWritable }) {
  const dir = config.logsDir;
  if (!fs.existsSync(dir)) {
    return result('logs_dir', false, `logs directory does not exist: ${dir}`, `Create ${dir} or run \`crewboss serve\`.`);
  }
  if (!isDir(dir)) {
    return result('logs_dir', false, `logs_dir is not a directory: ${dir}`, 'Point logs_dir in crewboss.json to a writable directory.');
  }
  try {
    if (checkWritable) {
      if (!checkWritable(dir)) throw new Error('not writable');
    } else {
      fs.accessSync(dir, fs.constants.W_OK);
    }
    return result('logs_dir', true, `writable (${dir})`);
  } catch (err) {
    return result('logs_dir', false, `logs directory is not writable (${dir}): ${err.message}`, `Grant write permissions to ${dir}.`);
  }
}

export function checkStalePauses(config, { store = null, nowMs, thresholdMs = STALE_PAUSE_THRESHOLD_MS }) {
  const handle = inspectStoreReadOnly(config, store);
  try {
    if (handle.missing || handle.openError) {
      return result('stale_pauses', false, handle.missing ? `store not found: ${handle.file}`
        : `cannot open store: ${handle.openError}`, 'Inspect the store and re-run `crewboss doctor`.');
    }
    const teams = store?.listTeams ? store.listTeams()
      : handle.db.prepare('SELECT name, paused_at FROM teams').all();
    const tasks = store?.listTasks ? store.listTasks({ recurring: true, status: 'paused', includeRetired: false })
      : handle.db.prepare("SELECT title, paused_at FROM tasks WHERE recurrence IS NOT NULL AND status = 'paused'").all();
    const paused = [];
    const stale = [];
    for (const [kind, rows] of [['team', teams], ['task', tasks]]) {
      for (const row of rows) {
        if (kind === 'team' && !row.paused_at) continue;
        const at = row.paused_at;
        const label = `${kind} ${kind === 'team' ? row.name : row.title} since ${at ?? 'unknown'}`;
        paused.push(label);
        const pausedMs = Date.parse(at);
        if (!Number.isFinite(pausedMs) || nowMs - pausedMs > thresholdMs) stale.push(label);
      }
    }
    return stale.length
      ? result('stale_pauses', false, stale.join('; '), 'Review these pauses and resume work when appropriate.')
      : result('stale_pauses', true, paused.length ? `paused within threshold: ${paused.join('; ')}` : 'no paused teams or recurring tasks');
  } catch (err) {
    return result('stale_pauses', false, `cannot inspect pauses: ${err.message}`, 'Inspect the store and re-run `crewboss doctor`.');
  } finally {
    handle.close();
  }
}

/** Run all read-only doctor checks and return `{ ok, checks }`. */
export async function runDoctor({
  config = null,
  configPath = null,
  configError = null,
  store = null,
  serveStatus = null,
  env = process.env,
  spawn = nodeSpawn,
  git: injectedGit = null,
  which = findBinaryAsync,
  platform = process.platform,
  unitDir = undefined,
  agentsDir = undefined,
  binPath = BIN_PATH,
  checkWritable = null,
  clock = Date.now,
} = {}) {
  const targetPath = configPath ?? config?.path ?? null;
  let validConfig = null;
  let configCheck;
  if (configError) {
    configCheck = result('config', false, configError, `Fix ${targetPath ?? 'crewboss.json'} and re-run \`crewboss doctor\`.`);
  } else if (!targetPath) {
    configCheck = result('config', false, 'config path not available', 'Pass --config or create crewboss.json.');
  } else {
    try {
      validConfig = loadConfig(targetPath, { skipMods: true });
      configCheck = result('config', true, validConfig.path);
    } catch (err) {
      configCheck = result('config', false, err.message, `Fix ${targetPath} and re-run \`crewboss doctor\`.`);
    }
  }

  if (!validConfig) {
    const skipped = (name) => result(name, false, 'skipped: config is invalid', 'Fix the configuration error first.');
    const checks = [
      configCheck,
      skipped('runners'),
      skipped('mods'),
      skipped('skills'),
      skipped('service'),
      skipped('serve'),
      skipped('store_integrity'),
      skipped('schema_version'),
      skipped('stale_pauses'),
      skipped('logs_dir'),
    ];
    return { ok: false, checks };
  }

  const git = injectedGit ?? ((args, dir) => spawnGit(args, dir, spawn, { env }));
  const nowVal = clock();
  const nowMs = nowVal instanceof Date ? nowVal.getTime() : Number(nowVal);

  const [runnersCheck, modsCheck] = await Promise.all([
    checkRunners(validConfig, { which, env }),
    checkMods(validConfig, { git }),
  ]);
  const skillsCheck = checkSkills(validConfig);
  const serviceCheck = checkServiceUnit(validConfig, { platform, unitDir, agentsDir, binPath });
  const { serveCheck, integrityCheck, schemaCheck } = checkStoreAndServe(validConfig, { store, serveStatus, nowMs });
  const pausesCheck = checkStalePauses(validConfig, { store, nowMs, thresholdMs: STALE_PAUSE_THRESHOLD_MS });
  const logsCheck = checkLogsDir(validConfig, { checkWritable });

  const checks = [
    configCheck,
    runnersCheck,
    modsCheck,
    skillsCheck,
    serviceCheck,
    serveCheck,
    integrityCheck,
    schemaCheck,
    pausesCheck,
    logsCheck,
  ];
  return { ok: checks.every((item) => item.ok), checks };
}
