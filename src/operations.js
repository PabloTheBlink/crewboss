/** Single operations registry shared by CLI, MCP, and HTTP adapters. */
import { spawn as nodeSpawn } from 'node:child_process';
import { parseArgs } from 'node:util';

import { hasRole, localOwnerActor, operationRole } from './auth.js';
import { APPROVAL_OPERATIONS } from './operations/approvals.js';
import { CONFIG_OPERATIONS } from './operations/config.js';
import { TEAM_OPERATIONS } from './operations/teams.js';
import { MEMBER_OPERATIONS } from './operations/members.js';
import { MEMORY_OPERATIONS } from './operations/memory.js';
import { withMemoryStore } from './memory-store.js';
import { MOD_OPERATIONS } from './operations/mods.js';
import { PROPOSAL_OPERATIONS } from './operations/proposals.js';
import { RUN_OPERATIONS } from './operations/runs.js';
import {
  forbidden, isObject, OperationError, ParamsError, parseIntParam, typedOperationError, validateInput,
} from './operations/schema.js';
import { SKILL_OPERATIONS } from './operations/skills.js';
import { SYSTEM_OPERATIONS } from './operations/system.js';
import { TASK_OPERATIONS } from './operations/tasks.js';
import { USAGE_OPERATIONS } from './operations/usage.js';
import { USER_OPERATIONS } from './operations/users.js';
import { WATCH_OPERATIONS } from './operations/watches.js';

export { OperationError, ParamsError, validateInput };

export const OPERATIONS = [
  ...RUN_OPERATIONS,
  ...USAGE_OPERATIONS,
  ...TASK_OPERATIONS,
  ...MEMORY_OPERATIONS,
  ...SKILL_OPERATIONS,
  ...SYSTEM_OPERATIONS,
  ...CONFIG_OPERATIONS,
  ...MOD_OPERATIONS,
  ...TEAM_OPERATIONS,
  ...MEMBER_OPERATIONS,
  ...WATCH_OPERATIONS,
  ...PROPOSAL_OPERATIONS,
  ...USER_OPERATIONS,
  ...APPROVAL_OPERATIONS,
];

export const TOOLS = OPERATIONS.map(({ mcp: name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
export const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
export const OPERATION_BY_MCP = new Map(OPERATIONS.map((operation) => [operation.mcp, operation]));
export const OPERATION_BY_NAME = new Map(OPERATIONS.map((operation) => [operation.name, operation]));

/** Derive the machine-readable registry schema directly from OPERATIONS for GET /api/schema. */
export function buildRegistrySchema() {
  return {
    groups: [...new Set(OPERATIONS.map((op) => op.group))],
    operations: OPERATIONS.map((op) => ({
      name: op.name,
      mcp: op.mcp,
      cli: op.cli?.words ?? null,
      group: op.group,
      view: op.view ?? null,
      role: operationRole(op),
      description: op.description,
      inputSchema: op.inputSchema,
      annotations: op.annotations,
      scheduleAfterWrite: op.scheduleAfterWrite === true,
      http: op.http ? { method: op.http.method, path: op.http.path } : null,
    })),
  };
}

/** Assert that `actor` has at least the minimum role required for `operation`. */
export function assertAuthorized(operation, actor) {
  const requiredRole = operationRole(operation);
  const effectiveActor = actor ?? localOwnerActor();
  if (!hasRole(effectiveActor.role, requiredRole)) {
    throw forbidden(`forbidden: ${operation.mcp} requires role '${requiredRole}' (current role: '${effectiveActor.role}')`);
  }
}

/** Validate input, enforce role authorization, and run a registered operation, mapping domain errors once. */
export function executeOperation(mcpName, input, ctx) {
  const operation = OPERATION_BY_MCP.get(mcpName);
  if (!operation) throw new ParamsError(`unknown operation: ${mcpName}`);
  assertAuthorized(operation, ctx?.actor);
  const valid = validateInput(input, operation.inputSchema, operation.mcp, operation.validate);
  try {
    const result = operation.handler(ctx, valid);
    return result && typeof result.then === 'function'
      ? result.catch((error) => { throw typedOperationError(error); })
      : result;
  } catch (error) {
    throw typedOperationError(error);
  }
}

/** Execute an operation and wake due work after a successful flagged write. */
export function executeScheduledOperation(mcpName, input, ctx, triggerScheduler = ctx.triggerScheduler) {
  const result = executeOperation(mcpName, input, ctx);
  const after = (resolved) => {
    if (OPERATION_BY_MCP.get(mcpName)?.scheduleAfterWrite) triggerScheduler?.();
    return resolved;
  };
  return result && typeof result.then === 'function' ? result.then(after) : after(result);
}

/** Shared execution context for serve's HTTP and channel operation adapters. */
export function serveOperationContext(ctx, extra = {}) {
  const now = new Date(ctx.clock?.() ?? Date.now());
  return {
    config: ctx.config, store: ctx.store ? withMemoryStore(ctx.store, ctx.config, { env: ctx.env ?? process.env }) : ctx.store,
    cwd: ctx.cwd ?? ctx.config?.root,
    syncExtensions: ctx.syncExtensions, syncSpawn: ctx.syncSpawn, syncKill: ctx.syncKill,
    taskCache: ctx.taskCache, spawn: ctx.spawn ?? nodeSpawn,
    spawnTask: ctx.spawnTask, spawnTeam: ctx.spawnTeam, spawnMember: ctx.spawnMember,
    kill: ctx.kill, isAlive: ctx.isAlive, isParentAlive: ctx.isParentAlive, stopGraceMs: ctx.stopGraceMs, stopKillGraceMs: ctx.stopKillGraceMs, sleep: ctx.sleep,
    getRunner: ctx.getRunner,
    git: ctx.git, fetch: ctx.fetch, lock: ctx.lock,
    which: ctx.which, platform: ctx.platform, unitDir: ctx.unitDir, agentsDir: ctx.agentsDir,
    binPath: ctx.binPath, checkWritable: ctx.checkWritable, serveStatus: ctx.serveStatus,
    approvalPollTimeoutMs: ctx.approvalPollTimeoutMs, approvalPollIntervalMs: ctx.approvalPollIntervalMs,
    env: ctx.env ?? process.env, stderr: ctx.stderr ?? process.stderr,
    triggerScheduler: ctx.triggerScheduler,
    actor: extra.actor ?? ctx.actor,
    now, nowIso: now.toISOString(), clock: () => now,
  };
}

// ---- HTTP route generation --------------------------------------------------------------

function compileHttpPath(http) {
  const names = [];
  const escaped = http.path.replace(/:([a-zA-Z0-9_]+)/g, (_, param) => {
    names.push(param);
    return `(${http.paramPatterns?.[param] ?? '[^/]+'})`;
  });
  return { regex: new RegExp(`^${escaped}$`), paramNames: names };
}

function queryToInput(operation, paramNames, params, query) {
  const out = {};
  paramNames.forEach((key, index) => {
    const rule = operation.inputSchema.properties[key];
    out[key] = isIntegerRule(rule) ? parseIntParam(params[index], key) : params[index];
  });
  for (const [key, rule] of Object.entries(operation.inputSchema.properties)) {
    if (key in out) continue;
    const raw = query.get(key);
    if (raw === null) continue;
    if (isIntegerRule(rule)) out[key] = parseIntParam(raw, key, rule);
    else if (rule.type === 'boolean') {
      if (raw === 'true' || raw === '1') out[key] = true;
      else if (raw === 'false' || raw === '0') out[key] = false;
      else throw new ParamsError(`${key} must be true or false`);
    } else {
      out[key] = raw;
    }
  }
  return out;
}

function isIntegerRule(rule) {
  if (!rule) return false;
  return rule.type === 'integer'
    || (Array.isArray(rule.type) && rule.type.includes('integer') && !rule.type.includes('string'));
}

function isIntegerStringRule(rule) {
  return Array.isArray(rule?.type) && rule.type.includes('integer') && rule.type.includes('string');
}

function finishHttpResult(value, status, format, ctx, req) {
  const wrap = (formatted) => (status === 200 ? formatted : [status, formatted]);
  const apply = (resolved) => {
    if (!format) return wrap(resolved);
    const formatted = format(resolved, ctx, req);
    return formatted && typeof formatted.then === 'function' ? formatted.then(wrap) : wrap(formatted);
  };
  return value && typeof value.then === 'function' ? value.then(apply) : apply(value);
}

/** Generate `[method, regex, handler, scheduleAfterWrite]` HTTP routes from the registry; static paths first. */
export function buildHttpRoutes(makeCtx) {
  const entries = OPERATIONS.filter((op) => op.http).map((op) => {
    const { regex, paramNames } = compileHttpPath(op.http);
    const status = op.http.status ?? 200;
    const handler = (params = [], query = new URLSearchParams(), body = {}, req = {}) => {
      const ctx = makeCtx(req);
      if (op.http.dispatch) {
        const redirected = op.http.dispatch(params, query, body, ctx);
        if (redirected) return executeScheduledOperation(redirected.mcp, redirected.input, ctx);
      }
      let input;
      if (op.http.input) {
        input = op.http.input(params, query, body, ctx);
      } else if (op.http.method === 'GET') {
        input = queryToInput(op, paramNames, params, query);
      } else {
        input = { ...body };
        paramNames.forEach((key, index) => {
          const rule = op.inputSchema.properties[key];
          input[key] = isIntegerRule(rule) ? parseIntParam(params[index], key) : params[index];
        });
      }
      const result = executeScheduledOperation(op.mcp, input, ctx);
      return finishHttpResult(result, status, op.http.format, ctx, req);
    };
    return { staticPath: paramNames.length === 0, route: [op.http.method, regex, handler, op.scheduleAfterWrite === true] };
  });
  return [
    ...entries.filter((e) => e.staticPath).map((e) => e.route),
    ...entries.filter((e) => !e.staticPath).map((e) => e.route),
  ];
}

// ---- CLI parsing and usage generation ---------------------------------------------------

const flagFor = (cli, key) => cli.flagNames?.[key] ?? key.replaceAll('_', '-');

function formatCliSignature(op) {
  const { cli, inputSchema } = op;
  const parts = [cli.words];
  const positionals = cli.positionals ?? [];
  const optionalPositionals = cli.optionalPositionals ?? [];
  const positionalSet = new Set([...positionals, ...optionalPositionals]);
  for (const key of positionals) parts.push(`<${key.replaceAll('_', '-')}>`);
  for (const key of optionalPositionals) parts.push(`[${key.replaceAll('_', '-')}]`);
  const clearByField = new Map(Object.entries(cli.clearFlags ?? {}).map(([flag, field]) => [field, flag]));
  const negatedByField = new Map(Object.entries(cli.negatedBooleans ?? {}).map(([flag, field]) => [field, flag]));
  for (const [key, rule] of Object.entries(inputSchema.properties)) {
    if (positionalSet.has(key)) continue;
    if (cli.boolPairs?.[key]) {
      const [yesFlag, noFlag] = cli.boolPairs[key];
      parts.push(`[--${yesFlag}|--${noFlag}]`);
      continue;
    }
    if (negatedByField.has(key)) {
      parts.push(`[--${negatedByField.get(key)}]`);
      continue;
    }
    const flag = flagFor(cli, key);
    const clear = clearByField.get(key);
    const val = rule.type === 'boolean' ? '' : ` ${rule.enum ? rule.enum.filter((v) => v !== null).join('|') : rule.type === 'object' ? 'JSON' : rule.type === 'array' ? 'LIST' : 'VAL'}`;
    parts.push(clear ? `[--${flag}${val}|--${clear}]` : `[--${flag}${val}]`);
  }
  if (!cli.surfaceOnly) parts.push('[--json]');
  return parts.join(' ');
}

/** Generate CLI help lines directly from the registry so commands and flags cannot drift. */
export function operationUsage() {
  return OPERATIONS.filter((op) => op.cli && !op.cli.surfaceOnly)
    .map((op) => `  ${formatCliSignature(op)}\n      ${op.description}`)
    .join('\n');
}

const CLI_OPERATIONS = OPERATIONS.filter((op) => op.cli && !op.cli.surfaceOnly);
const CLI_BY_WORDS = new Map(CLI_OPERATIONS.map((op) => [op.cli.words, op]));
const CLI_GROUPS = new Map();
for (const op of CLI_OPERATIONS) {
  const parts = op.cli.words.split(' ');
  if (parts.length === 2) {
    if (!CLI_GROUPS.has(parts[0])) CLI_GROUPS.set(parts[0], []);
    CLI_GROUPS.get(parts[0]).push(parts[1]);
  }
}

/**
 * Parse argv for a registered CLI operation, or return null if the command is CLI-only.
 * Throws ParamsError (exit 2) for usage or schema errors before opening config/store.
 */
export function parseCliOperation(command, rest, { extraGroupActions = {} } = {}) {
  const twoWords = rest.length ? CLI_BY_WORDS.get(`${command} ${rest[0]}`) : null;
  const oneWord = CLI_BY_WORDS.get(command) ?? null;
  const operation = twoWords ?? oneWord;
  if (!operation) {
    const groupActions = CLI_GROUPS.get(command);
    if (!groupActions) return null;
    const allowed = [...groupActions, ...(extraGroupActions[command] ?? [])];
    if (rest.length && allowed.includes(rest[0])) return null; // Handled by a CLI-only subcommand.
    throw new ParamsError(`${command} needs one of: ${allowed.join(', ')}`);
  }
  const args = twoWords ? rest.slice(1) : rest;
  const { cli, inputSchema } = operation;
  const requiredPosSpec = cli.positionals ?? [];
  const optionalPosSpec = cli.optionalPositionals ?? [];
  const positionalsSpec = [...requiredPosSpec, ...optionalPosSpec];
  const positionalSet = new Set(positionalsSpec);
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  const clearFlags = cli.clearFlags ?? {};
  const boolPairs = cli.boolPairs ?? {};
  const negatedBooleans = cli.negatedBooleans ?? {};
  const pairFields = new Set(Object.keys(boolPairs));
  const negatedFields = new Set(Object.values(negatedBooleans));

  for (const [key, rule] of Object.entries(inputSchema.properties)) {
    if (positionalSet.has(key) || pairFields.has(key) || negatedFields.has(key)) continue;
    options[flagFor(cli, key)] = { type: rule.type === 'boolean' ? 'boolean' : 'string' };
  }
  for (const flag of Object.keys(clearFlags)) options[flag] = { type: 'boolean' };
  for (const [yesFlag, noFlag] of Object.values(boolPairs)) {
    options[yesFlag] = { type: 'boolean' };
    options[noFlag] = { type: 'boolean' };
  }
  for (const flag of Object.keys(negatedBooleans)) options[flag] = { type: 'boolean' };

  let parsed;
  try { parsed = parseArgs({ args, options, allowPositionals: true, strict: true }); }
  catch (err) { throw new ParamsError(err.message); }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };

  const expectedRequired = requiredPosSpec;
  const expectedAll = positionalsSpec;
  if (positionals.length < expectedRequired.length || positionals.length > expectedAll.length) {
    throw new ParamsError(`${cli.words} needs ${expectedRequired.map((k) => `<${k.replaceAll('_', '-')}>`).join(' ') || 'no arguments'}`);
  }

  const parseCliValue = (rawValue, key, rule) => {
    if (isIntegerRule(rule)) return parseIntParam(rawValue, key, rule);
    // Opaque IDs may be either a numeric SQLite ID or a provider-defined string ID.
    // Preserve the latter instead of routing every value through integer parsing.
    if (isIntegerStringRule(rule) && /^[0-9]+$/.test(rawValue)) return parseIntParam(rawValue, key);
    if (rule?.type === 'object') {
      try {
        const obj = JSON.parse(rawValue);
        if (!isObject(obj)) throw new Error('not an object');
        return obj;
      } catch {
        throw new ParamsError(`${key} must be a JSON object`);
      }
    }
    if (rule?.type === 'array') {
      const trimmed = String(rawValue).trim();
      if (trimmed.startsWith('[')) {
        try {
          const arr = JSON.parse(trimmed);
          if (!Array.isArray(arr)) throw new Error('not an array');
          return arr;
        } catch {
          throw new ParamsError(`${key} must be a JSON array or comma-separated list`);
        }
      }
      return trimmed ? trimmed.split(',').map((s) => s.trim()).filter(Boolean) : [];
    }
    return rawValue;
  };
  const input = {};
  positionals.forEach((rawValue, index) => {
    const key = expectedAll[index];
    const rule = inputSchema.properties[key];
    input[key] = parseCliValue(rawValue, key, rule);
  });
  for (const [key, rule] of Object.entries(inputSchema.properties)) {
    if (positionalSet.has(key) || pairFields.has(key) || negatedFields.has(key)) continue;
    const raw = values[flagFor(cli, key)];
    if (raw === undefined) continue;
    input[key] = parseCliValue(raw, key, rule);
  }
  for (const [clearFlag, field] of Object.entries(clearFlags)) {
    const valueFlag = flagFor(cli, field);
    if (values[clearFlag] && values[valueFlag] !== undefined) {
      throw new ParamsError(`--${valueFlag} and --${clearFlag} cannot be combined`);
    }
    if (values[clearFlag]) input[field] = null;
  }
  for (const [field, [yesFlag, noFlag]] of Object.entries(boolPairs)) {
    if (values[yesFlag] && values[noFlag]) throw new ParamsError(`--${yesFlag} and --${noFlag} cannot be combined`);
    if (values[yesFlag]) input[field] = true;
    if (values[noFlag]) input[field] = false;
  }
  for (const [flag, field] of Object.entries(negatedBooleans)) {
    if (values[flag]) input[field] = false;
  }

  // Validate syntax/schema right away so usage errors exit 2 before opening config/store.
  validateInput(input, inputSchema, operation.mcp, operation.validate);

  return {
    command: 'operation',
    operation,
    operationInput: input,
    operationJson: Boolean(values.json),
  };
}
