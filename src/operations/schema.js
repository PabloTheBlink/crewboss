/** Shared JSON-schema subset, typed errors, input validation, and spawn helper for operations. */
import { parseModelArg } from '../candidates.js';
import { isDueDate } from '../due.js';
import { SyncError, UnsupportedError } from '../errors.js';
import { isValidScope } from '../memory.js';
import { TASK_PRIORITIES, TASK_STATUSES } from '../store.js';
import { BIN_PATH } from '../units.js';

export const prop = (type, description, extra = {}) => ({ type, description, ...extra });
export const str = (description, extra) => prop('string', description, extra);
export const nullableStr = (description, extra) => prop(['string', 'null'], description, extra);
export const num = (description, extra) => prop('integer', description, extra);
export const bool = (description) => prop('boolean', description);
export const strArray = (description) => prop('array', description, { items: { type: 'string' } });
export const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const id = num('Positive run or memory note ID.', { minimum: 1 });
export const memoryId = prop(['integer', 'string'], 'Opaque memory note ID (positive integer or UUID).');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isValidMemoryId = (value) => Number.isSafeInteger(value) && value > 0
  || typeof value === 'string' && ((/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) || UUID.test(value));
export const limit = num('Maximum results, from 1 to 500.', { minimum: 1, maximum: 500 });
export const text = str('Nonempty text.');
export const taskId = str('Task ID.');
export const scope = str('Memory scope: global, persona:<name>, project:<id>, task:<id>, team:<id>, or member:<id>.');
export const status = str('Task status.', { enum: TASK_STATUSES });
export const priority = str('Task priority.', { enum: TASK_PRIORITIES });
export const due = str('Due date as YYYY-MM-DD.');

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isPositiveInt = (v) => Number.isSafeInteger(v) && v > 0;

/** Typed operation failure with an HTTP status code (400, 404, 409, 501). */
export class OperationError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.status = statusCode;
  }
}

/** Syntactic or schema input validation error (HTTP 400, MCP -32602, CLI exit 2). */
export class ParamsError extends OperationError {
  constructor(message) {
    super(400, message);
  }
}

export const badRequest = (message) => new OperationError(400, message);
export const forbidden = (message) => new OperationError(403, message);
export const notFound = (message) => new OperationError(404, message);
export const conflict = (message) => new OperationError(409, message);
export const unsupported = (message) => new OperationError(501, message);

const NONEMPTY_KEYS = ['persona', 'task', 'message', 'project', 'title', 'id', 'text', 'query', 'name', 'dir', 'goal', 'team', 'member', 'role', 'lead', 'lead_role', 'collect', 'prompt_file', 'schedule', 'source', 'ref', 'action', 'identity'];
const UPDATE_TOOLS = new Set(['task_update', 'team_update', 'watch_update', 'member_update']);

/** Validate an operation's input against its JSON-schema subset and optional extra validator. */
export function validateInput(input, inputSchema, toolName, extraValidate = null) {
  if (!isObject(input)) throw new ParamsError('arguments must be an object');
  for (const key of Object.keys(input)) {
    if (!(key in inputSchema.properties)) throw new ParamsError(`unknown argument: ${key}`);
    const rule = inputSchema.properties[key];
    const value = input[key];
    const types = Array.isArray(rule.type) ? rule.type : [rule.type];
    const okType = types.some((t) => (
      t === 'null' ? value === null
        : t === 'integer' ? Number.isSafeInteger(value)
          : t === 'object' ? isObject(value)
            : t === 'array' ? Array.isArray(value)
              : typeof value === t
    ));
    if (!okType) throw new ParamsError(`${key} must be ${types.join(' or ')}`);
    if (Array.isArray(value) && rule.items?.type === 'string' && !value.every((item) => typeof item === 'string' && item.trim())) {
      throw new ParamsError(`${key} must be a list of nonempty strings`);
    }
    if (value !== null && ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum))) {
      if (rule.minimum !== undefined && rule.maximum !== undefined) {
        throw new ParamsError(`${key} must be an integer from ${rule.minimum} to ${rule.maximum}`);
      }
      throw new ParamsError(`${key} is out of range`);
    }
  }
  for (const key of inputSchema.required) {
    if (!(key in input)) throw new ParamsError(`missing argument: ${key}`);
  }
  if (UPDATE_TOOLS.has(toolName) && Object.keys(input).length === 1) {
    throw new ParamsError(`${toolName.replaceAll('_', ' ')} needs at least one field`);
  }
  if (extraValidate) {
    try { extraValidate(input); }
    catch (err) { throw err instanceof ParamsError ? err : new ParamsError(err.message); }
  }
  for (const key of Object.keys(input)) {
    const rule = inputSchema.properties[key];
    if (rule.enum && !rule.enum.includes(input[key])) throw new ParamsError(`${key} must be one of ${rule.enum.join(', ')}`);
  }
  for (const key of NONEMPTY_KEYS) {
    if (key in input && typeof input[key] === 'string' && !input[key].trim()) {
      throw new ParamsError(`${key} must not be empty`);
    }
  }
  if (input.message?.length > 10_000) throw new ParamsError('message is longer than 10000 characters');
  if (input.scope !== undefined && !isValidScope(input.scope)) throw new ParamsError('invalid memory scope');
  if (input.due !== undefined && (input.due === 'none' ? toolName !== 'task_update' : !isDueDate(input.due))) {
    throw new ParamsError('due must be YYYY-MM-DD');
  }
  if (input.due_before !== undefined && !isDueDate(input.due_before)) throw new ParamsError('due_before must be YYYY-MM-DD');
  if (input.model !== undefined) {
    try { parseModelArg(input.model); } catch (err) { throw new ParamsError(err.message); }
  }
  return input;
}

/** Map domain errors from store/tasks/watches into typed OperationErrors once. */
export function typedOperationError(error) {
  if (error instanceof OperationError || error instanceof UnsupportedError || error instanceof SyncError) return error;
  const msg = error?.message ?? '';
  if (/^(?:run|task|memory note|team|member|watch|report|message ref|user|identity|approval) not found/i.test(msg)) {
    return notFound(msg);
  }
  if (/(?:already |only open|owns |is managed by |cannot remove)/i.test(msg)) return conflict(msg);
  if (/(?:invalid |must |needs |required|cannot be empty|out of range|persona file not found|working directory not found|is not a recurring task|only applies to)/i.test(msg)) {
    return badRequest(msg);
  }
  return error;
}

/** Parse a query/CLI string as an integer; throws ParamsError on non-integer input. */
export function parseIntParam(raw, name, rule = null) {
  if (typeof raw === 'number') return raw;
  if (typeof raw !== 'string' || !/^-?[0-9]+$/.test(raw)) {
    if (rule?.minimum !== undefined && rule?.maximum !== undefined) {
      throw new ParamsError(`${name} must be an integer from ${rule.minimum} to ${rule.maximum}`);
    }
    throw new ParamsError(`${name} must be an integer`);
  }
  return Number(raw);
}

/** Spawn a detached crewboss CLI subprocess with the same config. */
export function detached(spawn, args, config, env, onFailure = () => {}) {
  const child = spawn(process.execPath, [BIN_PATH, '--config', config.path, ...args], {
    cwd: config.root, stdio: 'ignore', detached: true, env,
  });
  child.on?.('error', onFailure);
  child.on?.('close', (code) => { if (code !== 0) onFailure(new Error(`detached process exited with code ${code}`)); });
  child.unref?.();
  if (!isPositiveInt(child.pid)) throw new Error('detached process has no PID');
  return child.pid;
}
