/** Locate, load and validate foreman.json. */
import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from './errors.js';
import { isFile } from './fsutil.js';
import { TOOLS } from './runners/index.js';

export const TIER_SIZES = ['small', 'medium', 'large'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const NAME_RE = /^[a-z][a-z0-9_-]*$/;
export const CONFIG_ENV = 'FOREMAN_CONFIG';
export const DEFAULT_CONFIG = 'foreman.json';

const TOP_LEVEL_KEYS = new Set([
  'personas_dir', 'logs_dir', 'preamble', 'write_instructions', 'unit_prefix',
  'tiers', 'tracker', 'quota', 'routines',
]);
const CANDIDATE_KEYS = new Set(['tool', 'model', 'effort', 'paid']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => (v === undefined ? 'undefined' : JSON.stringify(v));

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.has(k)).sort();
}

export function validModel(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\r\n]/.test(value);
}

/** Resolve the config path: --config, then $FOREMAN_CONFIG, then ./foreman.json. */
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
  throw new ConfigError(`tracker type must be 'file' or 'command', got ${show(data.type)}`);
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

/** Load and validate a config file; relative paths resolve against its folder (the root). */
export function loadConfig(file) {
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

  const root = path.dirname(configPath);
  const unitPrefix = optionalString(data, 'unit_prefix', 'foreman-');
  if (!/^[A-Za-z0-9_.-]+$/.test(unitPrefix)) throw new ConfigError(`unit_prefix has invalid characters: ${show(unitPrefix)}`);
  const routines = data.routines ?? [];
  if (!Array.isArray(routines)) throw new ConfigError('routines must be a list');

  return {
    path: configPath,
    root,
    personasDir: relativeDir(data, 'personas_dir', 'agents', root),
    logsDir: relativeDir(data, 'logs_dir', 'logs/foreman', root),
    preamble: optionalString(data, 'preamble', ''),
    writeInstructions: optionalString(data, 'write_instructions', ''),
    unitPrefix,
    tiers: loadTiers(data.tiers),
    tracker: loadTracker(data.tracker ?? { type: 'file' }),
    quota: loadQuota(data.quota),
    routines,
  };
}
