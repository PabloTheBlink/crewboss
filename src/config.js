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
  'tiers', 'tracker', 'quota', 'channel', 'routines', 'memory', 'memory_max_bytes', 'ui', 'mods', 'tasks',
]);
const MAX_MEMORY_BYTES = 1_000_000;
const CANDIDATE_KEYS = new Set(['tool', 'model', 'effort', 'paid', 'network']);
const MOD_KEYS = new Set(['name', 'description', 'personas', 'routines', 'services', 'ui']);
const MOD_CONFIG_KEYS = new Set(['source', 'commit', 'routines', 'services']);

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

export function loadChannel(data) {
  if (data == null) return null;
  if (!isObject(data)) throw new ConfigError('channel must be null or an object');
  const unknown = unknownKeys(data, new Set(['command', 'options', 'timeout_seconds']));
  if (unknown.length) throw new ConfigError(`channel: unknown keys: ${unknown.join(', ')}`);
  const options = data.options ?? {};
  if (!isObject(options)) throw new ConfigError('channel: options must be an object');
  return { command: validateCommand(data.command, 'channel'), options,
    timeout_seconds: validateTimeout(data.timeout_seconds, 30, 'channel') };
}

const ROUTINE_KEYS = new Set([
  'name', 'enabled', 'schedule', 'mode', 'size', 'tool', 'model', 'effort', 'prompt', 'collect',
  'collect_timeout_minutes', 'timeout_minutes', 'project', 'assignee', 'team', 'allowed_tools', 'disallowed_tools', 'options',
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
  if ('team' in routine && !nonEmptyString(routine.team)) throw new ConfigError(`${where}: team must be a nonempty string`);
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

/** Load installed mods and activate only the routines named in crewboss.json. */
export function loadMods(data, root, workspaceRoutines, { skipMods = false } = {}) {
  if (!isObject(data)) throw new ConfigError('mods must be an object');
  const mods = {};
  const routines = [...workspaceRoutines];
  const services = [];
  const serviceUnits = new Set();
  const names = new Set(routines.map((routine) => routine.name));
  for (const [name, settings] of Object.entries(data)) {
    if (!NAME_RE.test(name)) throw new ConfigError(`invalid mod name: ${show(name)}`);
    if (!isObject(settings)) throw new ConfigError(`mod ${name}: settings must be an object`);
    const unknownSettings = unknownKeys(settings, MOD_CONFIG_KEYS);
    if (unknownSettings.length) throw new ConfigError(`mod ${name}: unknown config keys: ${unknownSettings.join(', ')}`);
    for (const key of ['source', 'commit']) {
      if (key in settings && !nonEmptyString(settings[key])) throw new ConfigError(`mod ${name}: ${key} must be a nonempty string`);
    }
    const selection = (key) => {
      const selected = key in settings ? settings[key] : [];
      if (!Array.isArray(selected) || !selected.every((item) => typeof item === 'string' && NAME_RE.test(item)) || new Set(selected).size !== selected.length) {
        throw new ConfigError(`mod ${name}: ${key} must be a list of unique ${key === 'routines' ? 'routine' : 'service'} names`);
      }
      return selected;
    };
    const selected = selection('routines');
    const selectedServices = selection('services');
    if (skipMods) continue;
    const dir = path.join(root, '.crewboss', 'mods', name);
    const manifestPath = path.join(dir, 'crewboss-mod.json');
    if (!isDir(dir) || !isFile(manifestPath)) {
      throw new ConfigError(`mod ${name} is not installed at ${dir}; run \`crewboss mod install\``);
    }
    const { manifest, personasDir, uiDir, declared, declaredServices } = validateModManifest(dir, name);
    for (const item of selected) {
      const routine = declared.find((entry) => entry.name === item);
      if (!routine) throw new ConfigError(`mod ${name}: unknown routine ${show(item)}`);
      const qualified = `${name}-${item}`;
      if (!NAME_RE.test(qualified) || names.has(qualified)) throw new ConfigError(`mod ${name}: routine name clash: ${qualified}`);
      names.add(qualified);
      routines.push({ ...routine, name: qualified, mod: name, modDir: dir, promptPath: path.resolve(dir, routine.prompt) });
    }
    for (const item of selectedServices) {
      const service = declaredServices.find((entry) => entry.name === item);
      if (!service) throw new ConfigError(`mod ${name}: unknown service ${show(item)}`);
      const qualified = `${name}-${item}`;
      if (serviceUnits.has(qualified)) throw new ConfigError(`mod ${name}: service name clash: ${qualified}`);
      serviceUnits.add(qualified);
      services.push({ ...service, name: qualified, mod: name, modDir: dir });
    }
    mods[name] = { name, dir, description: manifest.description ?? '', personasDir, uiDir, routines: declared,
      services: declaredServices, source: settings.source ?? null, commit: settings.commit ?? null };
  }
  return { mods, routines, services };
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
    const uiDir = 'ui' in manifest ? insideMod(dir, manifest.ui, `mod ${name}: ui`, { directory: true }) : null;
    if (uiDir) {
      const index = path.join(uiDir, 'index.html');
      if (!isFile(index) || !fs.realpathSync(index).startsWith(`${fs.realpathSync(uiDir)}${path.sep}`)) {
        throw new ConfigError(`mod ${name}: ui has no index.html inside its folder: ${uiDir}`);
      }
    }
    const declared = loadRoutines('routines' in manifest ? manifest.routines : [], dir);
    for (const routine of declared) insideMod(dir, routine.prompt, `mod ${name}: routine '${routine.name}' prompt`);
    const rawServices = 'services' in manifest ? manifest.services : [];
    if (!Array.isArray(rawServices)) throw new ConfigError(`mod ${name}: services must be a list`);
    const serviceNames = new Set();
    const declaredServices = rawServices.map((service) => {
      if (!isObject(service)) throw new ConfigError(`mod ${name}: service must be an object`);
      const unknownService = unknownKeys(service, new Set(['name', 'description', 'command']));
      if (unknownService.length) throw new ConfigError(`mod ${name}: unknown service keys: ${unknownService.join(', ')}`);
      if (typeof service.name !== 'string' || !NAME_RE.test(service.name) || serviceNames.has(service.name)) {
        throw new ConfigError(`mod ${name}: invalid or duplicate service name: ${show(service.name)}`);
      }
      serviceNames.add(service.name);
      if ('description' in service && typeof service.description !== 'string') throw new ConfigError(`mod ${name}: service ${service.name}: description must be a string`);
      const command = validateCommand(service.command, `mod ${name}: service ${service.name}`).map((arg) =>
        arg.startsWith('./') ? insideMod(dir, arg, `mod ${name}: service ${service.name} command`) : arg);
      return { ...service, command };
    });
    return { manifest, personasDir, uiDir, declared, declaredServices };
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
export function resolveUi(value, base, mods = {}) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`ui must be a nonempty directory path, got ${show(value)}`);
  if (value.startsWith('mod:')) {
    const name = value.slice(4);
    if (!Object.hasOwn(mods, name)) throw new ConfigError(`ui mod ${show(name)} is not configured`);
    if (!mods[name].uiDir) throw new ConfigError(`ui mod ${show(name)} has no ui folder`);
    return mods[name].uiDir;
  }
  return path.resolve(base, value);
}

/** Check a UI directory when serve starts or reloads its configuration. */
export function validateUi(value, base, mods = {}) {
  const resolved = resolveUi(value, base, mods);
  if (resolved === null) return null;
  if (!fs.existsSync(resolved)) throw new ConfigError(`ui ${show(value)} does not exist: ${resolved}`);
  if (!isDir(resolved)) throw new ConfigError(`ui ${show(value)} is not a directory: ${resolved}`);
  if (!isFile(path.join(resolved, 'index.html'))) throw new ConfigError(`ui ${show(value)} has no index.html: ${resolved}`);
  return resolved;
}

/** Load and validate a config file; relative paths resolve against the root (see resolveRoot). */
export function loadConfig(file, { ui = undefined, uiBase = process.cwd(), skipMods = false } = {}) {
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
  const { mods, routines, services } = loadMods(data.mods ?? {}, root, loadRoutines(data.routines ?? [], root), { skipMods });
  const routineNames = new Set(routines.map((routine) => routine.name));
  for (const service of services) {
    if (routineNames.has(`service-${service.name}`)) throw new ConfigError(`service unit name clash: service-${service.name}`);
  }
  const memoryMaxBytes = data.memory_max_bytes ?? 8192;
  if (!Number.isInteger(memoryMaxBytes) || memoryMaxBytes < 0 || memoryMaxBytes > MAX_MEMORY_BYTES) {
    throw new ConfigError(`memory_max_bytes must be an integer between 0 and ${MAX_MEMORY_BYTES}`);
  }
  if (data.memory !== undefined && (!isObject(data.memory) || unknownKeys(data.memory, new Set(['remember_answers'])).length
    || data.memory.remember_answers !== undefined && typeof data.memory.remember_answers !== 'boolean')) {
    throw new ConfigError('memory must be an object with optional boolean remember_answers');
  }
  if (data.tasks !== undefined && (!isObject(data.tasks) || unknownKeys(data.tasks, new Set(['stale_after_days'])).length
    || !Number.isInteger(data.tasks.stale_after_days)
    || data.tasks.stale_after_days < 1 || data.tasks.stale_after_days > 365)) {
    throw new ConfigError('tasks must be an object with stale_after_days integer from 1 to 365');
  }
  if (data.tasks?.stale_after_days !== undefined && routines.some((routine) => routine.name === 'tidy')) {
    throw new ConfigError('routine name tidy is reserved when tasks.stale_after_days is configured');
  }

  return {
    path: configPath,
    root,
    uiValue: ui === undefined ? data.ui : ui,
    uiPath: skipMods && String(ui === undefined ? data.ui : ui).startsWith('mod:') ? null
      : resolveUi(ui === undefined ? data.ui : ui, ui === undefined ? root : uiBase, mods),
    personasDir: relativeDir(data, 'personas_dir', 'agents', root),
    logsDir: relativeDir(data, 'logs_dir', 'logs/crewboss', root),
    preamble: optionalString(data, 'preamble', ''),
    writeInstructions: optionalString(data, 'write_instructions', ''),
    unitPrefix,
    tiers: loadTiers(data.tiers),
    tracker: loadTracker(data.tracker ?? { type: 'local' }),
    tasks: data.tasks ?? {},
    quota: loadQuota(data.quota),
    channel: loadChannel(data.channel),
    routines,
    services,
    mods,
    memoryMaxBytes,
    rememberAnswers: data.memory?.remember_answers ?? true,
  };
}
