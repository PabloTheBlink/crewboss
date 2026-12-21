/**
 * Pure schema-to-UI model builder, column heuristics, and input coercion.
 * Contains zero DOM references so node:test can import and test it directly.
 */

export const GROUP_ORDER = [
  'team',
  'member',
  'task',
  'watch',
  'run',
  'approval',
  'usage',
  'memory',
  'skill',
  'proposal',
  'mod',
  'config',
  'user',
  'system',
];

const GROUP_LABELS = {
  team: 'Teams',
  member: 'Members',
  task: 'Tasks',
  watch: 'Watches',
  run: 'Runs',
  approval: 'Approvals',
  usage: 'Usage',
  memory: 'Memory',
  skill: 'Skills',
  proposal: 'Proposals',
  mod: 'Mods',
  config: 'Config',
  user: 'Users',
  system: 'System',
};

export const LONG_TEXT_FIELD_NAMES = new Set([
  'text',
  'goal',
  'notes',
  'rules',
  'message',
  'body',
  'description',
  'prompt',
]);

const PRIORITY_COLUMNS = [
  'id',
  'run_id',
  'name',
  'title',
  'full_name',
  'status',
  'kind',
  'phase',
  'scope',
  'project',
  'project_name',
  'member_name',
  'team_name',
  'role',
  'priority',
  'due',
  'installed',
  'enabled',
  'paused_at',
  'source',
  'commit',
];

export const NULL_SENTINEL = '__crewboss_null__';

export function humanizeIdentifier(raw) {
  if (!raw) return '';
  return String(raw)
    .replaceAll(/[._-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function groupLabel(groupId) {
  return GROUP_LABELS[groupId] ?? humanizeIdentifier(groupId);
}

export function operationLabel(op) {
  const raw = op.name ?? op.mcp ?? '';
  const dot = raw.indexOf('.');
  if (dot >= 0) {
    const prefix = raw.slice(0, dot);
    const suffix = raw.slice(dot + 1);
    if (prefix === op.group || prefix === `${op.group}s`) {
      return humanizeIdentifier(suffix);
    }
  }
  return humanizeIdentifier(raw);
}

export function extractPathParams(httpPath) {
  if (typeof httpPath !== 'string') return [];
  const params = [];
  const re = /:([a-zA-Z0-9_]+)/g;
  let match;
  while ((match = re.exec(httpPath)) !== null) {
    params.push(match[1]);
  }
  return params;
}

function resolveSchemaType(rule) {
  const raw = rule?.type;
  if (Array.isArray(raw)) {
    const nonNull = raw.filter((t) => t !== 'null');
    // A union containing string is an opaque value, even when numeric values are
    // also accepted by the API (for example provider-backed memory IDs).
    return { baseType: nonNull.includes('string') ? 'string' : (nonNull[0] ?? 'string'), nullable: raw.includes('null') };
  }
  return { baseType: raw ?? 'string', nullable: false };
}

function isLongTextField(name) {
  const lower = String(name).toLowerCase();
  if (LONG_TEXT_FIELD_NAMES.has(lower)) return true;
  return /(?:_text|_notes|_body|_message|_rules|_goal|_prompt)$/.test(lower);
}

/** Map a single JSON-schema property rule into a UI field descriptor. */
export function buildFieldModel(name, rule, { required = false, inPath = false } = {}) {
  const { baseType, nullable } = resolveSchemaType(rule);
  const rawEnum = Array.isArray(rule?.enum) ? rule.enum : null;
  const options = rawEnum ? rawEnum.filter((v) => v !== null) : null;
  const isNullable = nullable || (rawEnum ? rawEnum.includes(null) : false);

  let control;
  if (options && options.length > 0) {
    control = 'select';
  } else if (baseType === 'boolean') {
    control = 'checkbox';
  } else if (baseType === 'integer' || baseType === 'number') {
    control = 'number';
  } else if (baseType === 'array') {
    control = 'lines';
  } else if (baseType === 'object') {
    control = 'json';
  } else if (isLongTextField(name)) {
    control = 'textarea';
  } else {
    control = 'text';
  }

  return {
    name,
    label: humanizeIdentifier(name),
    description: rule?.description ?? '',
    baseType,
    control,
    required: Boolean(required),
    nullable: isNullable,
    inPath: Boolean(inPath),
    options,
    min: rule?.minimum ?? null,
    max: rule?.maximum ?? null,
    step: baseType === 'integer' ? '1' : baseType === 'number' ? 'any' : null,
  };
}

/** Build a normalized OperationModel from a raw schema operation entry. */
export function buildOperationModel(op) {
  const properties = op.inputSchema?.properties ?? {};
  const requiredList = Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : [];
  const requiredSet = new Set(requiredList);
  const pathParams = extractPathParams(op.http?.path);
  const pathParamSet = new Set(pathParams);

  const fields = Object.entries(properties).map(([name, rule]) => buildFieldModel(name, rule, {
    required: requiredSet.has(name),
    inPath: pathParamSet.has(name),
  }));

  const readOnly = Boolean(op.annotations?.readOnlyHint);
  const destructive = Boolean(op.annotations?.destructiveHint);
  const idParam = pathParams[0]
    ?? (requiredList.length === 1 && ['id', 'run_id', 'name'].includes(requiredList[0]) ? requiredList[0] : null);

  return {
    name: op.name,
    mcp: op.mcp,
    cli: op.cli ?? null,
    group: op.group,
    view: op.view ?? null,
    role: op.role ?? (readOnly ? 'read' : 'operator'),
    label: operationLabel(op),
    description: op.description ?? '',
    http: op.http ? { method: op.http.method, path: op.http.path } : null,
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: Boolean(op.annotations?.idempotentHint),
      openWorldHint: Boolean(op.annotations?.openWorldHint),
    },
    scheduleAfterWrite: Boolean(op.scheduleAfterWrite),
    readOnly,
    destructive,
    requiresConfirm: destructive,
    hasConfirmField: Object.hasOwn(properties, 'confirm'),
    pathParams,
    idParam,
    fields,
    requiredFields: fields.filter((f) => f.required),
    filterFields: fields.filter((f) => !f.required),
  };
}

function pickPrimaryList(lists, groupId) {
  if (!lists.length) return null;
  const noRequired = lists.filter((op) => op.requiredFields.length === 0);
  const pool = noRequired.length ? noRequired : lists;
  const groupMatch = pool.find((op) => (
    op.name === `${groupId}.list`
    || op.name === `${groupId}s.list`
    || op.mcp === `${groupId}_list`
    || op.mcp === `${groupId}s_list`
  ));
  if (groupMatch) return groupMatch;
  const namedList = pool.find((op) => /\.list$/.test(op.name) || /_list$/.test(op.mcp));
  return namedList ?? pool[0];
}

function pickPrimaryDetail(details) {
  if (!details.length) return null;
  const withSingleId = details.filter((op) => op.idParam !== null && op.requiredFields.length === 1);
  const showOp = withSingleId.find((op) => /\.show$/.test(op.name) || /_show$/.test(op.mcp));
  if (showOp) return showOp;
  if (withSingleId.length) return withSingleId[0];
  return details[0];
}

/**
 * Transform a raw GET /api/schema payload into the complete UI model.
 * Groups appear in GROUP_ORDER with any unknown groups appended in schema order.
 */
export function buildUiModel(rawSchema) {
  const rawOps = Array.isArray(rawSchema?.operations) ? rawSchema.operations : [];
  const declaredGroups = Array.isArray(rawSchema?.groups) ? rawSchema.groups : [];
  const operations = rawOps.map(buildOperationModel);

  const byGroup = new Map();
  for (const g of declaredGroups) {
    if (!byGroup.has(g)) byGroup.set(g, []);
  }
  for (const op of operations) {
    if (!byGroup.has(op.group)) byGroup.set(op.group, []);
    byGroup.get(op.group).push(op);
  }

  const allGroupIds = [...byGroup.keys()];
  const orderedIds = [
    ...GROUP_ORDER.filter((g) => byGroup.has(g)),
    ...allGroupIds.filter((g) => !GROUP_ORDER.includes(g)),
  ];

  const groups = orderedIds.map((groupId) => {
    const groupOps = byGroup.get(groupId) ?? [];
    const lists = groupOps.filter((op) => op.view === 'list');
    const details = groupOps.filter((op) => op.view === 'detail');
    const writes = groupOps.filter((op) => !op.readOnly);
    const reads = groupOps.filter((op) => op.readOnly);
    const primaryList = pickPrimaryList(lists, groupId);
    const primaryDetail = pickPrimaryDetail(details);
    const detailIdParam = primaryDetail?.idParam ?? null;

    const itemWrites = detailIdParam
      ? writes.filter((op) => op.fields.some((f) => f.name === detailIdParam) || op.idParam === detailIdParam)
      : writes.filter((op) => op.idParam !== null);
    const itemWriteSet = new Set(itemWrites);
    const collectionWrites = writes.filter((op) => !itemWriteSet.has(op));

    return {
      id: groupId,
      label: groupLabel(groupId),
      operations: groupOps,
      lists,
      details,
      writes,
      reads,
      primaryList,
      primaryDetail,
      itemWrites,
      collectionWrites,
    };
  });

  return {
    groups,
    operations,
    groupsById: new Map(groups.map((g) => [g.id, g])),
    operationsByMcp: new Map(operations.map((op) => [op.mcp, op])),
    operationsByName: new Map(operations.map((op) => [op.name, op])),
  };
}

/** Extract the target identifier for a row given a detail operation. */
export function extractItemId(row, detailOp) {
  if (!row || typeof row !== 'object') return null;
  const param = detailOp?.idParam;
  if (param && row[param] !== undefined && row[param] !== null) return row[param];
  if (row.id !== undefined && row.id !== null) return row.id;
  if (row.run_id !== undefined && row.run_id !== null) return row.run_id;
  if (row.name !== undefined && row.name !== null) return row.name;
  return null;
}

function singularPrefix(op) {
  const raw = (op?.name ?? op?.mcp ?? '').split(/[._]/)[0].toLowerCase();
  return raw.endsWith('s') && raw.length > 1 ? raw.slice(0, -1) : raw;
}

/** Find the matching detail operation (if any) that rows of `listOp` should link to. */
export function detailOpForList(group, listOp) {
  if (!group || !listOp) return null;
  const idDetails = group.details.filter((op) => op.idParam !== null);
  if (!idDetails.length) return null;
  const isNamedList = /\.list$/.test(listOp.name) || /_list$/.test(listOp.mcp);
  if (isNamedList) {
    const prefix = singularPrefix(listOp);
    const matching = idDetails.filter((d) => singularPrefix(d) === prefix);
    if (matching.length) {
      return matching.find((d) => /\.show$/.test(d.name) || /_show$/.test(d.mcp)) ?? matching[0];
    }
  }
  if (group.lists.length === 1 && listOp === group.primaryList) {
    return group.primaryDetail?.idParam ? group.primaryDetail : idDetails[0];
  }
  return null;
}

const KNOWN_STATUS_BADGES = new Set([
  'ok', 'open', 'active', 'done',
  'warn', 'running', 'in_progress', 'issues', 'paused',
  'danger', 'error', 'failed',
  'neutral', 'skipped', 'retired',
]);

/**
 * Derive a row's display status generically:
 * - when `paused_at` is set, show "paused";
 * - else if `status` is present and nonempty, show `status`;
 * - else if the object has a `paused_at` field, show "active".
 */
export function deriveRowStatus(row) {
  if (!row || typeof row !== 'object') return undefined;
  if (row.paused_at) return 'paused';
  if (row.status !== undefined && row.status !== null && row.status !== '') return row.status;
  if (Object.hasOwn(row, 'paused_at')) return 'active';
  return row.status;
}

/** Map a status value to a safe CSS badge variant suffix. */
export function statusBadgeVariant(value) {
  const key = String(value ?? '').toLowerCase();
  return KNOWN_STATUS_BADGES.has(key) ? key : 'neutral';
}

/**
 * Derive table columns from returned rows.
 * Heuristic: id/name/title/status (and common summary keys) first, scalar columns
 * before nested objects, capped to keep tables compact.
 */
export function deriveColumns(rows, { maxColumns = 8 } = {}) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const seen = [];
  const seenSet = new Set();
  const sampleTypes = new Map();
  let hasPausedAt = false;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (Object.hasOwn(row, 'paused_at')) hasPausedAt = true;
    for (const [key, val] of Object.entries(row)) {
      if (!seenSet.has(key)) {
        seenSet.add(key);
        seen.push(key);
      }
      if (val !== null && val !== undefined && !sampleTypes.has(key)) {
        sampleTypes.set(key, Array.isArray(val) ? 'array' : typeof val);
      }
    }
  }
  if (hasPausedAt && !seenSet.has('status')) {
    seenSet.add('status');
    seen.push('status');
    sampleTypes.set('status', 'string');
  }

  const prioritized = [];
  const scalars = [];
  const complex = [];
  const prioritySet = new Set(PRIORITY_COLUMNS);

  for (const key of PRIORITY_COLUMNS) {
    if (seenSet.has(key)) prioritized.push(key);
  }
  for (const key of seen) {
    if (prioritySet.has(key)) continue;
    const t = sampleTypes.get(key);
    if (t === 'object' || t === 'array') complex.push(key);
    else scalars.push(key);
  }

  return [...prioritized, ...scalars, ...complex].slice(0, maxColumns).map((key) => ({
    key,
    label: humanizeIdentifier(key),
  }));
}

/** Format a cell value for compact table display with truncation metadata. */
export function formatCellValue(value, { maxLength = 72 } = {}) {
  if (value === null || value === undefined || value === '') {
    return { text: '—', full: '', truncated: false };
  }
  if (typeof value === 'boolean') {
    const text = value ? 'yes' : 'no';
    return { text, full: text, truncated: false };
  }
  if (typeof value === 'number') {
    const text = String(value);
    return { text, full: text, truncated: false };
  }
  let full;
  if (Array.isArray(value)) {
    if (!value.length) return { text: '—', full: '', truncated: false };
    const allPrimitive = value.every((item) => item === null || typeof item !== 'object');
    full = allPrimitive ? value.join(', ') : `${value.length} item${value.length === 1 ? '' : 's'}`;
  } else if (typeof value === 'object') {
    if (typeof value.name === 'string' && value.name) full = value.name;
    else if (typeof value.title === 'string' && value.title) full = value.title;
    else full = JSON.stringify(value);
  } else {
    full = String(value).replace(/\s+/g, ' ').trim();
  }
  if (!full) return { text: '—', full: '', truncated: false };
  if (full.length > maxLength) {
    return { text: `${full.slice(0, maxLength - 1)}…`, full, truncated: true };
  }
  return { text: full, full, truncated: false };
}

/**
 * Coerce a single raw UI value according to its FieldModel.
 * Client-side coercion only: does not duplicate server business validation.
 * Returns `{ include, value, error }`.
 */
export function coerceFieldValue(field, rawValue) {
  if (rawValue === undefined) {
    return { include: false, value: undefined, error: null };
  }

  if (field.nullable && (rawValue === null || rawValue === NULL_SENTINEL)) {
    return { include: true, value: null, error: null };
  }

  if (field.control === 'checkbox' || field.baseType === 'boolean') {
    if (typeof rawValue === 'boolean') return { include: true, value: rawValue, error: null };
    if (rawValue === '' || rawValue === null) return { include: false, value: undefined, error: null };
    if (rawValue === 'true' || rawValue === '1') return { include: true, value: true, error: null };
    if (rawValue === 'false' || rawValue === '0') return { include: true, value: false, error: null };
    return { include: false, value: undefined, error: `${field.label} must be true or false` };
  }

  if (field.control === 'number' || field.baseType === 'integer' || field.baseType === 'number') {
    if (typeof rawValue === 'number') {
      if (!Number.isFinite(rawValue)) return { include: false, value: undefined, error: `${field.label} must be a valid number` };
      if (field.baseType === 'integer' && !Number.isSafeInteger(rawValue)) {
        return { include: false, value: undefined, error: `${field.label} must be an integer` };
      }
      return { include: true, value: rawValue, error: null };
    }
    const trimmed = String(rawValue).trim();
    if (trimmed === '') {
      return { include: false, value: undefined, error: null };
    }
    if (field.baseType === 'integer') {
      if (!/^-?\d+$/.test(trimmed)) {
        return { include: false, value: undefined, error: `${field.label} must be an integer` };
      }
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num)) {
        return { include: false, value: undefined, error: `${field.label} must be a safe integer` };
      }
      return { include: true, value: num, error: null };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { include: false, value: undefined, error: `${field.label} must be a number` };
    }
    return { include: true, value: num, error: null };
  }

  if (field.control === 'lines' || field.baseType === 'array') {
    if (Array.isArray(rawValue)) {
      return { include: true, value: rawValue.map((item) => String(item)), error: null };
    }
    const str = String(rawValue);
    if (!str.trim()) {
      return field.required
        ? { include: true, value: [], error: null }
        : { include: false, value: undefined, error: null };
    }
    const lines = str.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    return { include: true, value: lines, error: null };
  }

  if (field.control === 'json' || field.baseType === 'object') {
    if (rawValue !== null && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
      return { include: true, value: rawValue, error: null };
    }
    const str = String(rawValue).trim();
    if (!str) {
      return { include: false, value: undefined, error: null };
    }
    let parsed;
    try {
      parsed = JSON.parse(str);
    } catch (err) {
      return { include: false, value: undefined, error: `${field.label}: invalid JSON (${err.message})` };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { include: false, value: undefined, error: `${field.label} must be a JSON object` };
    }
    return { include: true, value: parsed, error: null };
  }

  // String or enum select
  const str = String(rawValue);
  if (str === '' && !field.required) {
    return { include: false, value: undefined, error: null };
  }
  return { include: true, value: str, error: null };
}

/** Coerce a map of raw field inputs into `{ values, errors }`. */
export function coerceFormValues(fields, rawValues) {
  const values = {};
  const errors = {};
  for (const field of fields) {
    const raw = rawValues?.[field.name];
    const coerced = coerceFieldValue(field, raw);
    if (coerced.error) {
      errors[field.name] = coerced.error;
    } else if (coerced.include) {
      values[field.name] = coerced.value;
    }
  }
  return { values, errors };
}

/** Build an HTTP request `{ method, url, body }` from an OperationModel and coerced values. */
export function buildOperationRequest(op, values = {}) {
  if (!op?.http) throw new Error(`operation ${op?.name ?? '?'} has no HTTP binding`);
  const method = op.http.method.toUpperCase();
  const usedInPath = new Set();
  const pathname = op.http.path.replace(/:([a-zA-Z0-9_]+)/g, (_, param) => {
    const val = values[param];
    if (val === undefined || val === null || String(val).trim() === '') {
      throw new Error(`missing required path parameter: ${param}`);
    }
    usedInPath.add(param);
    return encodeURIComponent(String(val));
  });

  const rest = {};
  for (const [key, val] of Object.entries(values)) {
    if (usedInPath.has(key) || val === undefined) continue;
    rest[key] = val;
  }

  if (method === 'GET' || method === 'HEAD') {
    const query = new URLSearchParams();
    for (const [key, val] of Object.entries(rest)) {
      if (val === null) continue;
      query.set(key, typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val));
    }
    const qs = query.toString();
    return { method, url: qs ? `${pathname}?${qs}` : pathname, body: undefined };
  }

  return { method, url: pathname, body: rest };
}

/** Describe the target of a destructive operation for the confirmation dialog. */
export function describeOperationTarget(op, values = {}) {
  const candidates = [op.idParam, 'id', 'run_id', 'name', 'title', 'source', 'team', 'member', 'persona', 'dir']
    .filter(Boolean);
  for (const key of candidates) {
    const val = values[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val);
    }
  }
  return op.group;
}

/**
 * Format an aggregated usage cost (`{ cost_usd, unknown_cost_runs }`) for the web panel.
 * Distinguishes known costs from unknown (null) costs and never renders `$0` for unknown.
 */
export function formatUsageCost(usage, { decimals = 4, empty = '—' } = {}) {
  const cost = usage?.cost_usd;
  const hasCost = typeof cost === 'number' && Number.isFinite(cost);
  const unknown = Number(usage?.unknown_cost_runs ?? 0);
  const runLabel = unknown === 1 ? '1 run without price' : `${unknown} runs without price`;
  if (hasCost && unknown > 0) return `$${cost.toFixed(decimals)} (+${runLabel})`;
  if (hasCost) return `$${cost.toFixed(decimals)}`;
  if (unknown > 0) return `unknown (${runLabel})`;
  return empty;
}

/** Format an aggregated usage cost for a stat card (primary value + optional unknown-cost note). */
export function formatUsageCostCard(usage, { decimals = 4 } = {}) {
  const cost = usage?.cost_usd;
  const hasCost = typeof cost === 'number' && Number.isFinite(cost);
  const unknown = Number(usage?.unknown_cost_runs ?? 0);
  const runLabel = unknown === 1 ? '1 run without price' : `${unknown} runs without price`;
  if (hasCost) {
    return { value: `$${cost.toFixed(decimals)}`, note: unknown > 0 ? `+${runLabel}` : '' };
  }
  if (unknown > 0) {
    return { value: 'unknown', note: runLabel };
  }
  return { value: '—', note: '' };
}
