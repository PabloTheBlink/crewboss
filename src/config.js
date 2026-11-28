/** Locate, load and validate crewboss.json. */
import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from './errors.js';
import { isDir, isFile } from './fsutil.js';
import { TOOLS } from './runners/index.js';

export const TIER_SIZES = ['small', 'medium', 'large'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const NAME_RE = /^[a-z][a-z0-9_-]*$/;
export const CONFIG_ENV = 'CREWBOSS_CONFIG';
export const DEFAULT_CONFIG = 'crewboss.json';

const TOP_LEVEL_KEYS = new Set([
  'root', 'personas_dir', 'logs_dir', 'preamble', 'write_instructions', 'unit_prefix',
  'tiers', 'tracker', 'quota', 'routines', 'memory_max_bytes', 'ui',
]);
const MAX_MEMORY_BYTES = 1_000_000;
const CANDIDATE_KEYS = new Set(['tool', 'model', 'effort', 'paid']);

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

export function loadTracker(data) {
  if (!isObject(data)) throw new ConfigError('tracker must be an object');
  if (data.type === 'local') {
    const unknown = unknownKeys(data, new Set(['type']));
    if (unknown.length) throw new ConfigError(`tracker local: unknown keys: ${unknown.join(', ')}`);
    return { type: 'local' };
  }
  if (data.type === 'file') {
    const unknown = unknownKeys(data, new Set(['type', 'dir']));
    if (unknown.length) throw new ConfigError(`tracker file: unknown keys: ${unknown.join(', ')}`);
    const dir = data.dir ?? 'reports';
    if (typeof dir !== 'string' || !dir.trim()) throw new ConfigError('tracker file: dir must be a nonempty string');
    return { type: 'file', dir };
  }
  if (data.type === 'command') {
    const unknown = unknownKeys(data, new Set(['type', 'command', 'options', 'timeout_seconds']));
    if (unknown.length) throw new ConfigError(`tracker command: unknown keys: ${unknown.join(', ')}`);
    const options = data.options ?? {};
    if (!isObject(options)) throw new ConfigError('tracker command: options must be an object');
    return {
      type: 'command',
      command: validateCommand(data.command, 'tracker command'),
      options,
      timeout_seconds: validateTimeout(data.timeout_seconds, 60, 'tracker command'),
    };
  }
  throw new ConfigError(`tracker type must be 'local', 'file' or 'command', got ${show(data.type)}`);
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

const ROUTINE_KEYS = new Set([
  'name', 'enabled', 'schedule', 'mode', 'size', 'tool', 'model', 'effort', 'prompt', 'collect',
  'collect_timeout_minutes', 'timeout_minutes', 'project', 'assignee', 'allowed_tools', 'disallowed_tools', 'options',
]);
export const ROUTINE_MODES = ['read', 'write'];
const MAX_MINUTES = 1440;

const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
const validMinutes = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_MINUTES;

function validateRoutine(routine, seen, root) {
  if (!isObject(routine)) throw new ConfigError('each routine must be an object');
  const { name } = routine;
  if (typeof name !== 'string' || !NAME_RE.test(name) || seen.has(name)) {
    throw new ConfigError(`invalid or duplicate routine name: ${show(name)}`);
  }
  seen.add(name);
  const where = `routine '${name}'`;
  const unknown = unknownKeys(routine, ROUTINE_KEYS);
  if (unknown.length) throw new ConfigError(`${where}: unknown keys: ${unknown.join(', ')}`);
  if (typeof routine.enabled !== 'boolean') throw new ConfigError(`${where}: enabled must be a boolean`);
  if (!validModel(routine.schedule)) throw new ConfigError(`${where}: invalid schedule`);
  const mode = routine.mode ?? 'read';
  if (!ROUTINE_MODES.includes(mode)) throw new ConfigError(`${where}: mode must be read or write`);

  if ('size' in routine) {
    if ('tool' in routine || 'model' in routine || 'effort' in routine) {
      throw new ConfigError(`${where}: use either size or tool + model, not both`);
    }
    if (!TIER_SIZES.includes(routine.size)) throw new ConfigError(`${where}: invalid size ${show(routine.size)}`);
  } else {
    if (!TOOLS.has(routine.tool)) throw new ConfigError(`${where}: invalid tool ${show(routine.tool)}`);
    if (!validModel(routine.model)) throw new ConfigError(`${where}: invalid model ${show(routine.model)}`);
    if ('effort' in routine && !EFFORTS.includes(routine.effort)) {
      throw new ConfigError(`${where}: invalid effort ${show(routine.effort)}`);
    }
  }

  if (!nonEmptyString(routine.prompt)) throw new ConfigError(`${where}: missing prompt`);
  const promptPath = path.resolve(root, routine.prompt);
  const inside = path.relative(root, promptPath);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside) || !isFile(promptPath)) {
    throw new ConfigError(`${where}: prompt must be an existing file inside ${root}`);
  }
  if ('collect' in routine && !nonEmptyString(routine.collect)) throw new ConfigError(`${where}: invalid collect command`);
  if (!validMinutes(routine.timeout_minutes)) throw new ConfigError(`${where}: timeout_minutes must be 1..${MAX_MINUTES}`);
  if ('collect_timeout_minutes' in routine) {
    if (!validMinutes(routine.collect_timeout_minutes)) {
      throw new ConfigError(`${where}: collect_timeout_minutes must be 1..${MAX_MINUTES}`);
    }
    if (routine.collect_timeout_minutes >= routine.timeout_minutes) {
      throw new ConfigError(`${where}: collect_timeout_minutes must be less than timeout_minutes`);
    }
  }
  if (!nonEmptyString(routine.project)) throw new ConfigError(`${where}: project must be a nonempty string`);
  if (!nonEmptyString(routine.assignee)) throw new ConfigError(`${where}: assignee must be a nonempty string`);
  const toolList = (key) => {
    const list = routine[key] ?? [];
    if (!Array.isArray(list) || !list.every(nonEmptyString)) throw new ConfigError(`${where}: ${key} must be a list of names`);
    return list;
  };
  const allowedTools = toolList('allowed_tools');
  const disallowedTools = toolList('disallowed_tools');
  if ('options' in routine && !isObject(routine.options)) throw new ConfigError(`${where}: options must be an object`);
  return { ...routine, mode, allowed_tools: allowedTools, disallowed_tools: disallowedTools };
}

/** Validate the routines list; prompts must be files inside the root. */
export function loadRoutines(data, root) {
  if (!Array.isArray(data)) throw new ConfigError('routines must be a list');
  const seen = new Set();
  return data.map((routine) => validateRoutine(routine, seen, root));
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

/** Resolve an optional static UI path without checking the filesystem. */
export function resolveUi(value, base) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`ui must be a nonempty directory path, got ${show(value)}`);
  return path.resolve(base, value);
}

/** Check a UI directory when serve starts or reloads its configuration. */
export function validateUi(value, base) {
  const resolved = resolveUi(value, base);
  if (resolved === null) return null;
  if (!fs.existsSync(resolved)) throw new ConfigError(`ui ${show(value)} does not exist: ${resolved}`);
  if (!isDir(resolved)) throw new ConfigError(`ui ${show(value)} is not a directory: ${resolved}`);
  if (!isFile(path.join(resolved, 'index.html'))) throw new ConfigError(`ui ${show(value)} has no index.html: ${resolved}`);
  return resolved;
}

/** Load and validate a config file; relative paths resolve against the root (see resolveRoot). */
export function loadConfig(file, { ui = undefined, uiBase = process.cwd() } = {}) {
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
  const routines = loadRoutines(data.routines ?? [], root);
  const memoryMaxBytes = data.memory_max_bytes ?? 8192;
  if (!Number.isInteger(memoryMaxBytes) || memoryMaxBytes < 0 || memoryMaxBytes > MAX_MEMORY_BYTES) {
    throw new ConfigError(`memory_max_bytes must be an integer between 0 and ${MAX_MEMORY_BYTES}`);
  }

  return {
    path: configPath,
    root,
    uiValue: ui === undefined ? data.ui : ui,
    uiPath: resolveUi(ui === undefined ? data.ui : ui, ui === undefined ? root : uiBase),
    personasDir: relativeDir(data, 'personas_dir', 'agents', root),
    logsDir: relativeDir(data, 'logs_dir', 'logs/crewboss', root),
    preamble: optionalString(data, 'preamble', ''),
    writeInstructions: optionalString(data, 'write_instructions', ''),
    unitPrefix,
    tiers: loadTiers(data.tiers),
    tracker: loadTracker(data.tracker ?? { type: 'local' }),
    quota: loadQuota(data.quota),
    routines,
    memoryMaxBytes,
  };
}
