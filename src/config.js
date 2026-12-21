/** Locate, load and validate crewboss.json. */
import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from './errors.js';
import { isDir, isFile } from './fsutil.js';
import { onCalendarToLaunchd } from './launchd.js';
import { TOOLS } from './runners/index.js';

export const TIER_SIZES = ['small', 'medium', 'large'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const NAME_RE = /^[a-z][a-z0-9_-]*$/;
export const MEMBER_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]*(?: [\p{L}\p{N}_-]+)*$/u;
export const CONFIG_ENV = 'CREWBOSS_CONFIG';
export const DEFAULT_CONFIG = 'crewboss.json';

const TOP_LEVEL_KEYS = new Set([
  'root', 'personas_dir', 'skills_dir', 'logs_dir', 'preamble', 'write_instructions', 'unit_prefix',
  'tiers', 'sync', 'quota', 'tasks', 'tidy', 'memory', 'memory_max_bytes', 'mods', 'policy', 'server', 'prices',
]);
const MAX_MEMORY_BYTES = 1_000_000;
const CANDIDATE_KEYS = new Set(['tool', 'model', 'effort', 'paid', 'network']);
const MOD_KEYS = new Set(['name', 'description', 'personas', 'skills', 'tasks', 'services', 'channels', 'ui', 'memory']);
const MOD_CONFIG_KEYS = new Set(['source', 'commit', 'tasks', 'services', 'channels', 'ui', 'memory']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => (v === undefined ? 'undefined' : JSON.stringify(v));

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.has(k)).sort();
}

export function validModel(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value);
}

/** Resolve the config path: --config, then $CREWBOSS_CONFIG, then ./crewboss.json. */
export function findConfig({ cliPath = null, env = process.env, cwd = process.cwd() } = {}) {
  const file = path.resolve(cwd, cliPath || env[CONFIG_ENV] || DEFAULT_CONFIG);
  if (!isFile(file)) throw new ConfigError(`config file not found: ${file}`);
  return file;
}

export function validateCandidate(candidate, where) {
  if (!isObject(candidate)) throw new ConfigError(`${where}: each candidate must be an object`);
  const unknown = unknownKeys(candidate, CANDIDATE_KEYS);
  if (unknown.length) throw new ConfigError(`${where}: unknown keys in candidate: ${unknown.join(', ')}`);
  if (!TOOLS.has(candidate.tool)) {
    throw new ConfigError(`${where}: invalid tool ${show(candidate.tool)}, expected one of ${[...TOOLS].sort().join(', ')}`);
  }
  if (!validModel(candidate.model)) throw new ConfigError(`${where}: invalid model ${show(candidate.model)}`);
  if ('paid' in candidate && typeof candidate.paid !== 'boolean') {
    throw new ConfigError(`${where}: paid must be a boolean`);
  }
  if ('network' in candidate && typeof candidate.network !== 'boolean') {
    throw new ConfigError(`${where}: network must be a boolean`);
  }
  if ('effort' in candidate && !EFFORTS.includes(candidate.effort)) {
    throw new ConfigError(`${where}: invalid effort ${show(candidate.effort)}`);
  }
  return { ...candidate, paid: candidate.paid ?? false };
}

/** Validate tiers: exactly small, medium and large, each a list of candidates. */
export function loadTiers(data) {
  if (!isObject(data)) throw new ConfigError('tiers must be an object');
  const keys = Object.keys(data).sort();
  if (keys.join() !== [...TIER_SIZES].sort().join()) {
    throw new ConfigError(`tiers must have exactly: ${TIER_SIZES.join(', ')}`);
  }
  const tiers = {};
  for (const size of TIER_SIZES) {
    if (!Array.isArray(data[size])) throw new ConfigError(`tier '${size}' must be a list of candidates`);
    tiers[size] = data[size].map((c) => validateCandidate(c, `tier '${size}'`));
  }
  return tiers;
}

function optionalString(data, key, fallback) {
  const value = data[key] ?? fallback;
  if (typeof value !== 'string') throw new ConfigError(`${key} must be a string`);
  return value;
}

function relativeDir(data, key, fallback, root) {
  const value = optionalString(data, key, fallback);
  if (!value.trim()) throw new ConfigError(`${key} must not be empty`);
  return path.resolve(root, value);
}

function validateCommand(value, where) {
  if (!Array.isArray(value) || !value.length || !value.every((p) => typeof p === 'string' && p !== '')) {
    throw new ConfigError(`${where}: command must be a nonempty list of strings`);
  }
  return value;
}

function validateTimeout(value, fallback, where) {
  const timeout = value ?? fallback;
  if (!Number.isInteger(timeout) || timeout < 1) {
    throw new ConfigError(`${where}: timeout_seconds must be a positive integer`);
  }
  return timeout;
}

export function loadSync(data) {
  if (data === undefined) return [];
  if (!Array.isArray(data)) throw new ConfigError('sync must be a list');
  const seen = new Set();
  return data.map((entry) => {
    if (!isObject(entry)) throw new ConfigError('each sync entry must be an object');
    if (entry.type !== 'file' && entry.type !== 'command') {
      throw new ConfigError(`sync type must be 'file' or 'command', got ${show(entry.type)}`);
    }
    const name = entry.name ?? entry.type;
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      throw new ConfigError(`sync ${entry.type}: invalid name ${show(entry.name)}`);
    }
    if (seen.has(name)) throw new ConfigError(`duplicate sync extension name: ${name}`);
    seen.add(name);
    if (entry.type === 'file') {
      const unknown = unknownKeys(entry, new Set(['name', 'type', 'dir']));
      if (unknown.length) throw new ConfigError(`sync file: unknown keys: ${unknown.join(', ')}`);
      const dir = entry.dir ?? 'reports';
      if (typeof dir !== 'string' || !dir.trim()) throw new ConfigError('sync file: dir must be a nonempty string');
      return { name, type: 'file', dir };
    }
    const unknown = unknownKeys(entry, new Set(['name', 'type', 'command', 'options', 'timeout_seconds']));
    if (unknown.length) throw new ConfigError(`sync command: unknown keys: ${unknown.join(', ')}`);
    const options = entry.options ?? {};
    if (!isObject(options)) throw new ConfigError('sync command: options must be an object');
    return {
      name,
      type: 'command',
      command: validateCommand(entry.command, 'sync command'),
      options,
      timeout_seconds: validateTimeout(entry.timeout_seconds, 60, 'sync command'),
    };
  });
}

const PRICE_KEYS = new Set(['input', 'output', 'cached']);

/** Validate optional `prices` table: {"tool:model": {"input": usd_per_mtok, "output": ..., "cached"?: ...}}. */
export function loadPrices(data) {
  if (data === undefined) return {};
  if (!isObject(data)) throw new ConfigError('prices must be an object');
  const result = {};
  for (const [key, entry] of Object.entries(data)) {
    const colon = key.indexOf(':');
    const tool = colon > 0 ? key.slice(0, colon) : '';
    const model = colon > 0 ? key.slice(colon + 1) : '';
    if (!TOOLS.has(tool) || !validModel(model)) {
      throw new ConfigError(`prices key ${show(key)} must be "tool:model" with tool in ${[...TOOLS].sort().join(', ')}`);
    }
    const where = `prices['${key}']`;
    if (!isObject(entry)) throw new ConfigError(`${where} must be an object with input and output rates`);
    const unknown = unknownKeys(entry, PRICE_KEYS);
    if (unknown.length) throw new ConfigError(`${where}: unknown keys: ${unknown.join(', ')}`);
    for (const field of ['input', 'output']) {
      if (!(field in entry) || typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0) {
        throw new ConfigError(`${where}.${field} must be a non-negative finite number (USD per million tokens)`);
      }
    }
    const cached = 'cached' in entry ? entry.cached : 0;
    if (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) {
      throw new ConfigError(`${where}.cached must be a non-negative finite number (USD per million tokens)`);
    }
    result[key] = { input: entry.input, output: entry.output, cached };
  }
  return result;
}

export function loadQuota(data) {
  if (data == null) return null;
  if (!isObject(data)) throw new ConfigError('quota must be null or {"command": [...]}');
  const unknown = unknownKeys(data, new Set(['command', 'timeout_seconds']));
  if (unknown.length) throw new ConfigError(`quota: unknown keys: ${unknown.join(', ')}`);
  return {
    command: validateCommand(data.command, 'quota'),
    timeout_seconds: validateTimeout(data.timeout_seconds, 30, 'quota'),
  };
}

// ---- Policy (today's hardcoded prompt/round numbers, configurable with the same defaults) ----

const POLICY_NUMERIC_KEYS = {
  message_max_chars: { prop: 'messageMaxChars', min: 20, max: 2000, default: 200 },
  max_messages_per_turn: { prop: 'maxMessagesPerTurn', min: 1, max: 10, default: 1 },
  heartbeat_minutes: { prop: 'heartbeatMinutes', min: 15, max: 7 * 24 * 60, default: 180 },
  default_next_check_minutes: { prop: 'defaultNextCheckMinutes', min: 15, max: 7 * 24 * 60, default: 1440 },
  session_resume_window_minutes: { prop: 'sessionResumeWindowMinutes', min: 1, max: 24 * 60, default: 180 },
  session_max_age_minutes: { prop: 'sessionMaxAgeMinutes', min: 1, max: 30 * 24 * 60, default: 1440 },
  member_work_interval_minutes: { prop: 'memberWorkIntervalMinutes', min: 0, max: 7 * 24 * 60, default: 60 },
  error_backoff_minutes: { prop: 'errorBackoffMinutes', min: 1, max: 240, default: 30 },
  max_parallel_agents: { prop: 'maxParallelAgents', min: 1, max: 100, default: 3 },
  approval_timeout_minutes: { prop: 'approvalTimeoutMinutes', min: 1, max: 1440, default: 30 },
};
const POLICY_KEYS = new Set([...Object.keys(POLICY_NUMERIC_KEYS), 'brief_text', 'deep_round_text',
  'coordinator_team', 'ops_team', 'max_proactive_user_messages_per_day', 'approval']);

function validateDeepRoundText(value) {
  if (!isObject(value)) throw new ConfigError('policy deep_round_text must be an object');
  const unknown = unknownKeys(value, new Set(['en', 'es']));
  if (unknown.length) throw new ConfigError(`policy deep_round_text: unknown keys: ${unknown.join(', ')}`);
  for (const lang of ['en', 'es']) {
    if (!(lang in value)) continue;
    if (!isObject(value[lang])) throw new ConfigError(`policy deep_round_text.${lang} must be an object`);
    const unknownLang = unknownKeys(value[lang], new Set(['deep', 'sweep']));
    if (unknownLang.length) throw new ConfigError(`policy deep_round_text.${lang}: unknown keys: ${unknownLang.join(', ')}`);
    for (const kind of ['deep', 'sweep']) {
      if (kind in value[lang] && (typeof value[lang][kind] !== 'string' || !value[lang][kind].trim())) {
        throw new ConfigError(`policy deep_round_text.${lang}.${kind} must be a nonempty string`);
      }
    }
  }
  return value;
}

/**
 * Validate the optional `policy` section: numeric knobs (message length, heartbeat cadence,
 * session windows, default next check) with today's hardcoded values as defaults, plus optional
 * text overrides for the daily brief and deep/sweep round guidance, and quiet routing. A team overrides guidance
 * informally, through its own `rules` text, which prompts always place above the general guidance.
 */
export function loadPolicy(data = {}) {
  if (!isObject(data)) throw new ConfigError('policy must be an object');
  const unknown = unknownKeys(data, POLICY_KEYS);
  if (unknown.length) throw new ConfigError(`policy: unknown keys: ${unknown.join(', ')}`);
  const result = {};
  for (const [jsonKey, spec] of Object.entries(POLICY_NUMERIC_KEYS)) {
    const value = data[jsonKey] ?? spec.default;
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      throw new ConfigError(`policy ${jsonKey} must be an integer from ${spec.min} to ${spec.max}`);
    }
    result[spec.prop] = value;
  }
  if ('brief_text' in data && (typeof data.brief_text !== 'string' || !data.brief_text.trim())) {
    throw new ConfigError('policy brief_text must be a nonempty string');
  }
  result.briefText = data.brief_text ?? null;
  result.deepRoundText = 'deep_round_text' in data ? validateDeepRoundText(data.deep_round_text) : null;
  for (const [key, prop] of [['coordinator_team', 'coordinatorTeam'], ['ops_team', 'opsTeam']]) {
    const value = data[key] ?? null;
    if (value !== null && (typeof value !== 'string' || !value.trim())) {
      throw new ConfigError(`policy ${key} must be a nonempty team name or null`);
    }
    result[prop] = value;
  }
  const cap = data.max_proactive_user_messages_per_day ?? null;
  if (cap !== null && (!Number.isInteger(cap) || cap < 0)) {
    throw new ConfigError('policy max_proactive_user_messages_per_day must be a nonnegative integer or null');
  }
  result.maxProactiveUserMessagesPerDay = cap;
  const approval = data.approval ?? [];
  if (!Array.isArray(approval) || !approval.every(nonEmptyString)) {
    throw new ConfigError('policy approval must be a list of tool/command patterns');
  }
  result.approval = approval;
  return result;
}

const CONFIG_TASK_KEYS = new Set([
  'name', 'title', 'enabled', 'member', 'role', 'team', 'schedule', 'every_minutes',
  'goal', 'prompt', 'collect', 'collect_timeout_minutes', 'timeout_minutes', 'mode',
  'size', 'tool', 'model', 'effort', 'project',
  'allowed_tools', 'disallowed_tools', 'approval', 'options', 'temporary_codex_home',
  'deep_size', 'deep_allow_paid', 'deep_max_per_hour',
]);
export const TASK_MODES = ['read', 'write'];
const MAX_MINUTES = 1440;
const MAX_EVERY_MINUTES = 7 * 24 * 60;

const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
const validMinutes = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_MINUTES;

function validateConfigTask(task, seen, root) {
  if (!isObject(task)) throw new ConfigError('each task must be an object');
  const { name } = task;
  if (typeof name !== 'string' || !NAME_RE.test(name) || seen.has(name)) {
    throw new ConfigError(`invalid or duplicate task name: ${show(name)}`);
  }
  seen.add(name);
  const where = `task '${name}'`;
  const unknown = unknownKeys(task, CONFIG_TASK_KEYS);
  if (unknown.length) throw new ConfigError(`${where}: unknown keys: ${unknown.join(', ')}`);

  if (!nonEmptyString(task.member) || task.member.trim().length > 80 || !MEMBER_NAME_RE.test(task.member.trim())) {
    throw new ConfigError(`${where}: member must be a valid member name`);
  }
  if ('title' in task && !nonEmptyString(task.title)) throw new ConfigError(`${where}: title must be a nonempty string`);
  if ('role' in task && !nonEmptyString(task.role)) throw new ConfigError(`${where}: role must be a nonempty string`);
  if ('team' in task && !nonEmptyString(task.team)) throw new ConfigError(`${where}: team must be a nonempty string`);
  const enabled = 'enabled' in task ? task.enabled : true;
  if (typeof enabled !== 'boolean') throw new ConfigError(`${where}: enabled must be a boolean`);

  if ('schedule' in task && 'every_minutes' in task) {
    throw new ConfigError(`${where}: use either schedule or every_minutes, not both`);
  }
  if ('schedule' in task) {
    if (!validModel(task.schedule)) throw new ConfigError(`${where}: invalid schedule`);
    try { onCalendarToLaunchd(task.schedule); }
    catch (err) { throw new ConfigError(`${where}: invalid schedule: ${err.message}`); }
  }
  if ('every_minutes' in task) {
    if (!Number.isInteger(task.every_minutes) || task.every_minutes < 1 || task.every_minutes > MAX_EVERY_MINUTES) {
      throw new ConfigError(`${where}: every_minutes must be an integer from 1 to ${MAX_EVERY_MINUTES}`);
    }
  }

  const mode = task.mode ?? 'read';
  if (!TASK_MODES.includes(mode)) throw new ConfigError(`${where}: mode must be read or write`);

  if ('size' in task) {
    if ('tool' in task || 'model' in task || 'effort' in task) {
      throw new ConfigError(`${where}: use either size or tool + model, not both`);
    }
    if (!TIER_SIZES.includes(task.size)) throw new ConfigError(`${where}: invalid size ${show(task.size)}`);
  } else if ('tool' in task || 'model' in task || 'effort' in task) {
    if (!TOOLS.has(task.tool)) throw new ConfigError(`${where}: invalid tool ${show(task.tool)}`);
    if (!validModel(task.model)) throw new ConfigError(`${where}: invalid model ${show(task.model)}`);
    if ('effort' in task && !EFFORTS.includes(task.effort)) {
      throw new ConfigError(`${where}: invalid effort ${show(task.effort)}`);
    }
  }

  if (!('prompt' in task) && !('goal' in task)) {
    throw new ConfigError(`${where}: missing prompt or goal`);
  }
  if ('goal' in task && !nonEmptyString(task.goal)) throw new ConfigError(`${where}: goal must be a nonempty string`);
  if ('prompt' in task) {
    if (!nonEmptyString(task.prompt)) throw new ConfigError(`${where}: missing prompt`);
    const promptPath = path.resolve(root, task.prompt);
    const inside = path.relative(root, promptPath);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside) || !isFile(promptPath)) {
      throw new ConfigError(`${where}: prompt must be an existing file inside ${root}`);
    }
  }
  if ('collect' in task && !nonEmptyString(task.collect)) throw new ConfigError(`${where}: invalid collect command`);
  if ('timeout_minutes' in task && !validMinutes(task.timeout_minutes)) {
    throw new ConfigError(`${where}: timeout_minutes must be 1..${MAX_MINUTES}`);
  }
  if ('collect_timeout_minutes' in task) {
    if (!validMinutes(task.collect_timeout_minutes)) {
      throw new ConfigError(`${where}: collect_timeout_minutes must be 1..${MAX_MINUTES}`);
    }
    const effectiveTimeout = task.timeout_minutes ?? 60;
    if (task.collect_timeout_minutes >= effectiveTimeout) {
      throw new ConfigError(`${where}: collect_timeout_minutes must be less than timeout_minutes`);
    }
  }
  if ('project' in task && !nonEmptyString(task.project)) throw new ConfigError(`${where}: project must be a nonempty string`);
  if ('deep_size' in task && !TIER_SIZES.includes(task.deep_size)) throw new ConfigError(`${where}: invalid deep_size ${show(task.deep_size)}`);
  if ('deep_allow_paid' in task && typeof task.deep_allow_paid !== 'boolean') {
    throw new ConfigError(`${where}: deep_allow_paid must be a boolean`);
  }
  if ('deep_max_per_hour' in task && (!Number.isInteger(task.deep_max_per_hour) || task.deep_max_per_hour < 0 || task.deep_max_per_hour > 100)) {
    throw new ConfigError(`${where}: deep_max_per_hour must be an integer from 0 to 100`);
  }
  if ('temporary_codex_home' in task && typeof task.temporary_codex_home !== 'boolean') {
    throw new ConfigError(`${where}: temporary_codex_home must be a boolean`);
  }
  const toolList = (key) => {
    const list = task[key] ?? [];
    if (!Array.isArray(list) || !list.every(nonEmptyString)) throw new ConfigError(`${where}: ${key} must be a list of names`);
    return list;
  };
  const allowedTools = toolList('allowed_tools');
  const disallowedTools = toolList('disallowed_tools');
  const approval = toolList('approval');
  if ('options' in task && !isObject(task.options)) throw new ConfigError(`${where}: options must be an object`);
  return {
    ...task,
    member: task.member.trim(),
    enabled,
    mode,
    allowed_tools: allowedTools,
    disallowed_tools: disallowedTools,
    approval,
  };
}

/** Validate the tasks list; any prompt must be a file inside the root. */
export function loadTasks(data, root) {
  if (!Array.isArray(data)) throw new ConfigError('tasks must be a list');
  const seen = new Set();
  return data.map((task) => validateConfigTask(task, seen, root));
}

function insideMod(modDir, value, where, { directory = false } = {}) {
  if (!nonEmptyString(value) || path.isAbsolute(value)) throw new ConfigError(`${where} must be a nonempty relative path`);
  const resolved = path.resolve(modDir, value);
  const relative = path.relative(modDir, resolved);
  if ((!relative && !directory) || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ConfigError(`${where} must be inside ${modDir}`);
  }
  const valid = directory ? isDir(resolved) : isFile(resolved);
  const realDir = fs.realpathSync(modDir);
  const realPath = valid ? fs.realpathSync(resolved) : null;
  if (!valid || !(directory && realPath === realDir || realPath.startsWith(`${realDir}${path.sep}`))) {
    throw new ConfigError(`${where} must be ${directory ? 'an existing folder' : 'an existing file'} inside ${modDir}`);
  }
  return resolved;
}

/** Load installed mods and activate only the named tasks, services, channels, and UIs. */
export function loadMods(data, root, workspaceTasks, { skipMods = false } = {}) {
  if (!isObject(data)) throw new ConfigError('mods must be an object');
  const mods = {};
  const tasks = [...workspaceTasks];
  const services = [];
  const channels = [];
  const uis = [];
  const serviceUnits = new Set();
  const channelNames = new Set();
  const names = new Set(tasks.map((task) => task.name));
  let memoryProviders = 0;
  for (const [name, settings] of Object.entries(data)) {
    if (!NAME_RE.test(name)) throw new ConfigError(`invalid mod name: ${show(name)}`);
    if (!isObject(settings)) throw new ConfigError(`mod ${name}: settings must be an object`);
    const unknownSettings = unknownKeys(settings, MOD_CONFIG_KEYS);
    if (unknownSettings.length) throw new ConfigError(`mod ${name}: unknown config keys: ${unknownSettings.join(', ')}`);
    for (const key of ['source', 'commit']) {
      if (key in settings && !nonEmptyString(settings[key])) throw new ConfigError(`mod ${name}: ${key} must be a nonempty string`);
    }
    if ('ui' in settings && typeof settings.ui !== 'boolean') {
      throw new ConfigError(`mod ${name}: ui must be a boolean`);
    }
    const uiEnabled = settings.ui === true;
    const selection = (key) => {
      const selected = key in settings ? settings[key] : [];
      if (!Array.isArray(selected) || !selected.every((item) => typeof item === 'string' && NAME_RE.test(item)) || new Set(selected).size !== selected.length) {
        throw new ConfigError(`mod ${name}: ${key} must be a list of unique ${key.slice(0, -1)} names`);
      }
      return selected;
    };
    if ('memory' in settings && typeof settings.memory !== 'boolean') throw new ConfigError(`mod ${name}: memory must be a boolean`);
    if (settings.memory === true && ++memoryProviders > 1) throw new ConfigError('only one memory provider mod may be enabled at a time');
    const selected = selection('tasks');
    const selectedServices = selection('services');
    const selectedChannels = selection('channels');
    if (skipMods) continue;
    const dir = path.join(root, '.crewboss', 'mods', name);
    const manifestPath = path.join(dir, 'crewboss-mod.json');
    if (!isDir(dir) || !isFile(manifestPath)) {
      throw new ConfigError(`mod ${name} is not installed at ${dir}; run \`crewboss mod install\``);
    }
    const { manifest, personasDir, skillsDir, uiDir, memory, declared, declaredServices, declaredChannels } = validateModManifest(dir, name);
    if (settings.memory === true && !memory) throw new ConfigError(`mod ${name}: manifest has no memory provider`);
    for (const item of selected) {
      const task = declared.find((entry) => entry.name === item);
      if (!task) throw new ConfigError(`mod ${name}: unknown task ${show(item)}`);
      const qualified = `${name}-${item}`;
      if (!NAME_RE.test(qualified) || names.has(qualified)) throw new ConfigError(`mod ${name}: task name clash: ${qualified}`);
      names.add(qualified);
      tasks.push({
        ...task,
        name: qualified,
        mod: name,
        modDir: dir,
        ...(task.prompt ? { promptPath: path.resolve(dir, task.prompt) } : {}),
      });
    }
    for (const item of selectedServices) {
      const service = declaredServices.find((entry) => entry.name === item);
      if (!service) throw new ConfigError(`mod ${name}: unknown service ${show(item)}`);
      const qualified = `${name}-${item}`;
      if (serviceUnits.has(qualified)) throw new ConfigError(`mod ${name}: service name clash: ${qualified}`);
      serviceUnits.add(qualified);
      services.push({ ...service, name: qualified, mod: name, modDir: dir });
    }
    for (const item of selectedChannels) {
      const channel = declaredChannels.find((entry) => entry.name === item);
      if (!channel) throw new ConfigError(`mod ${name}: unknown channel ${show(item)}`);
      const qualified = `${name}-${item}`;
      if (channelNames.has(qualified)) throw new ConfigError(`mod ${name}: channel name clash: ${qualified}`);
      channelNames.add(qualified);
      channels.push({ ...channel, name: qualified, mod: name, modDir: dir });
    }
    if (uiEnabled) {
      if (!uiDir) throw new ConfigError(`mod ${name}: manifest has no ui folder`);
      uis.push({
        mod: name,
        name: manifest.name,
        description: manifest.description ?? '',
        dir: uiDir,
        path: `/mods/${name}/`,
      });
    }
    mods[name] = { name, dir, description: manifest.description ?? '', personasDir, skillsDir, uiDir, uiEnabled,
      memory, memoryEnabled: settings.memory === true, tasks: declared,
      services: declaredServices, channels: declaredChannels, source: settings.source ?? null, commit: settings.commit ?? null };
  }
  return { mods, tasks, services, channels, uis };
}

/** Validate one installed checkout with the same rules used by loadConfig. */
export function validateModManifest(dir, name) {
  const manifestPath = path.join(dir, 'crewboss-mod.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (err) { throw new ConfigError(`mod ${name}: invalid manifest JSON: ${err.message}`); }
  if (!isObject(manifest)) throw new ConfigError(`mod ${name}: manifest must be an object`);
  const unknown = unknownKeys(manifest, MOD_KEYS);
  if (unknown.length) throw new ConfigError(`mod ${name}: unknown manifest keys: ${unknown.join(', ')}`);
  if (typeof manifest.name !== 'string' || !NAME_RE.test(manifest.name)) throw new ConfigError(`mod ${name}: invalid manifest name: ${show(manifest.name)}`);
  if (manifest.name !== name) throw new ConfigError(`mod ${name}: manifest name must match installed name`);
  if ('description' in manifest && typeof manifest.description !== 'string') throw new ConfigError(`mod ${name}: description must be a string`);
  const personasDir = 'personas' in manifest ? insideMod(dir, manifest.personas, `mod ${name}: personas`, { directory: true }) : null;
  const skillsDir = 'skills' in manifest ? insideMod(dir, manifest.skills, `mod ${name}: skills`, { directory: true }) : null;
  const uiDir = 'ui' in manifest ? insideMod(dir, manifest.ui, `mod ${name}: ui`, { directory: true }) : null;
  let memory = null;
  if ('memory' in manifest) {
    if (!isObject(manifest.memory)) throw new ConfigError(`mod ${name}: memory must be an object`);
    const unknownMemory = unknownKeys(manifest.memory, new Set(['command', 'description']));
    if (unknownMemory.length) throw new ConfigError(`mod ${name}: unknown memory keys: ${unknownMemory.join(', ')}`);
    if (typeof manifest.memory.description !== 'string' || !manifest.memory.description.trim()) throw new ConfigError(`mod ${name}: memory description must be a nonempty string`);
    const command = validateCommand(manifest.memory.command, `mod ${name}: memory`).map((arg) =>
      arg.startsWith('./') ? insideMod(dir, arg, `mod ${name}: memory command`) : arg);
    memory = { command, description: manifest.memory.description };
  }
  if (uiDir) {
    const index = path.join(uiDir, 'index.html');
    if (!isFile(index) || !fs.realpathSync(index).startsWith(`${fs.realpathSync(uiDir)}${path.sep}`)) {
      throw new ConfigError(`mod ${name}: ui has no index.html inside its folder: ${uiDir}`);
    }
  }
  const declared = loadTasks('tasks' in manifest ? manifest.tasks : [], dir);
  for (const task of declared) {
    if (task.prompt) insideMod(dir, task.prompt, `mod ${name}: task '${task.name}' prompt`);
  }
  const declarations = (kind) => {
    const entries = kind in manifest ? manifest[kind] : [];
    if (!Array.isArray(entries)) throw new ConfigError(`mod ${name}: ${kind} must be a list`);
    const seen = new Set();
    return entries.map((entry) => {
      const label = kind.slice(0, -1);
      if (!isObject(entry)) throw new ConfigError(`mod ${name}: ${label} must be an object`);
      const unknown = unknownKeys(entry, new Set(['name', 'description', 'command']));
      if (unknown.length) throw new ConfigError(`mod ${name}: unknown ${label} keys: ${unknown.join(', ')}`);
      if (typeof entry.name !== 'string' || !NAME_RE.test(entry.name) || seen.has(entry.name)) {
        throw new ConfigError(`mod ${name}: invalid or duplicate ${label} name: ${show(entry.name)}`);
      }
      seen.add(entry.name);
      if ('description' in entry && typeof entry.description !== 'string') throw new ConfigError(`mod ${name}: ${label} ${entry.name}: description must be a string`);
      const command = validateCommand(entry.command, `mod ${name}: ${label} ${entry.name}`).map((arg) =>
        arg.startsWith('./') ? insideMod(dir, arg, `mod ${name}: ${label} ${entry.name} command`) : arg);
      return { ...entry, command };
    });
  };
  const declaredServices = declarations('services');
  const declaredChannels = declarations('channels');
  return { manifest, personasDir, skillsDir, uiDir, memory, declared, declaredServices, declaredChannels };
}

/**
 * The workspace root: the `root` key resolved against the config file's folder, or that folder
 * when `root` is absent. Every other relative path in the config resolves against it.
 */
export function resolveRoot(data, configPath) {
  const configDir = path.dirname(configPath);
  if (!('root' in data)) return configDir;
  const value = data.root;
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`root must be a nonempty string, got ${show(value)}`);
  const root = path.resolve(configDir, value);
  if (!fs.existsSync(root)) throw new ConfigError(`root ${show(value)} does not exist: ${root}`);
  if (!isDir(root)) throw new ConfigError(`root ${show(value)} is not a directory: ${root}`);
  return root;
}

export function loadServer(value) {
  if (value === undefined) return { host: '127.0.0.1', port: 4317, public_url: null, trusted_identity_header: null };
  if (!isObject(value)) throw new ConfigError('server must be an object');
  const unknown = unknownKeys(value, new Set(['host', 'port', 'public_url', 'trusted_identity_header']));
  if (unknown.length) throw new ConfigError(`server: unknown keys: ${unknown.join(', ')}`);
  const host = 'host' in value ? value.host : '127.0.0.1';
  const port = 'port' in value ? value.port : 4317;
  const publicUrl = value.public_url ?? null;
  const trustedIdentityHeader = value.trusted_identity_header ?? null;
  if (typeof host !== 'string' || !host.trim() || /[\s/]/.test(host)) throw new ConfigError('server.host must be a host name or address');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('server.port must be an integer from 0 to 65535');
  if (publicUrl !== null) {
    if (typeof publicUrl !== 'string') throw new ConfigError('server.public_url must be an http or https origin');
    let url;
    try { url = new URL(publicUrl); } catch { throw new ConfigError('server.public_url must be an http or https origin'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
      throw new ConfigError('server.public_url must be an http or https origin');
  }
  if (trustedIdentityHeader !== null) {
    if (typeof trustedIdentityHeader !== 'string' || !/^[A-Za-z0-9-]+$/.test(trustedIdentityHeader)) {
      throw new ConfigError('server.trusted_identity_header must be an HTTP header name or null');
    }
  }
  if (['0.0.0.0', '::', '[::]'].includes(host) && !publicUrl) throw new ConfigError('server.public_url is required for a wildcard host');
  return { host, port, public_url: publicUrl, trusted_identity_header: trustedIdentityHeader };
}

/** Load and validate a config file; relative paths resolve against the root (see resolveRoot). */
export function loadConfig(file, { skipMods = false } = {}) {
  const configPath = path.resolve(file);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') throw new ConfigError(`config file not found: ${configPath}`);
    if (err instanceof SyntaxError) throw new ConfigError(`config ${configPath} is not valid JSON: ${err.message}`);
    throw err;
  }
  if (!isObject(data)) throw new ConfigError('config must be a JSON object');
  const unknown = unknownKeys(data, TOP_LEVEL_KEYS);
  if (unknown.length) throw new ConfigError(`unknown config keys: ${unknown.join(', ')}`);
  if (!('tiers' in data)) throw new ConfigError('config needs tiers');

  const root = resolveRoot(data, configPath);
  const unitPrefix = optionalString(data, 'unit_prefix', 'crewboss-');
  if (!/^[A-Za-z0-9_.-]+$/.test(unitPrefix)) throw new ConfigError(`unit_prefix has invalid characters: ${show(unitPrefix)}`);
  const { mods, tasks, services, channels, uis } = loadMods(data.mods ?? {}, root, loadTasks(data.tasks ?? [], root), { skipMods });
  const memoryMaxBytes = data.memory_max_bytes ?? 8192;
  if (!Number.isInteger(memoryMaxBytes) || memoryMaxBytes < 0 || memoryMaxBytes > MAX_MEMORY_BYTES) {
    throw new ConfigError(`memory_max_bytes must be an integer between 0 and ${MAX_MEMORY_BYTES}`);
  }
  if (data.memory !== undefined && (!isObject(data.memory) || unknownKeys(data.memory, new Set(['remember_answers'])).length
    || data.memory.remember_answers !== undefined && typeof data.memory.remember_answers !== 'boolean')) {
    throw new ConfigError('memory must be an object with optional boolean remember_answers');
  }
  if (data.tidy !== undefined && (!isObject(data.tidy) || unknownKeys(data.tidy, new Set(['stale_after_days'])).length
    || !Number.isInteger(data.tidy.stale_after_days)
    || data.tidy.stale_after_days < 1 || data.tidy.stale_after_days > 365)) {
    throw new ConfigError('tidy must be an object with stale_after_days integer from 1 to 365');
  }

  return {
    path: configPath,
    root,
    server: loadServer(data.server),
    personasDir: relativeDir(data, 'personas_dir', 'agents', root),
    skillsDir: relativeDir(data, 'skills_dir', 'skills', root),
    logsDir: relativeDir(data, 'logs_dir', 'logs/crewboss', root),
    preamble: optionalString(data, 'preamble', ''),
    writeInstructions: optionalString(data, 'write_instructions', ''),
    unitPrefix,
    tiers: loadTiers(data.tiers),
    sync: loadSync(data.sync),
    tasks,
    tidy: data.tidy ?? {},
    quota: loadQuota(data.quota),
    services,
    channels,
    uis,
    mods,
    memoryMaxBytes,
    rememberAnswers: data.memory?.remember_answers ?? true,
    policy: loadPolicy(data.policy),
    prices: loadPrices(data.prices),
  };
}
