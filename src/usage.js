/** Usage and cost helpers: compute USD cost from CLI reports or config prices, and normalize date bounds. */

const MTOK = 1_000_000;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Strip a leading `tool:` prefix and trailing `@effort` suffix from a candidate label. */
export function normalizeModelKey(tool, model) {
  if (typeof model !== 'string' || !model.trim()) return null;
  let clean = model.trim();
  if (tool && clean.startsWith(`${tool}:`)) clean = clean.slice(tool.length + 1);
  const at = clean.indexOf('@');
  if (at > 0) clean = clean.slice(0, at);
  return clean.trim() || null;
}

/**
 * Resolve USD cost for a run:
 * 1. Use the CLI-reported cost when present and valid.
 * 2. Otherwise compute from `prices` (`"tool:model": { input, output, cached }`), checking
 *    `tool:actualModel` first and falling back to `tool:model`.
 * 3. Return null when unknown (never guessed, no hard-coded prices).
 */
export function computeCostUsd({
  tool = null,
  model = null,
  actualModel = null,
  usage = null,
  cliCostUsd = null,
  prices = null,
} = {}) {
  if (isValidNumber(cliCostUsd)) return Math.round(cliCostUsd * 1e8) / 1e8;
  if (!usage || !tool || !prices || typeof prices !== 'object') return null;

  const hasTokens = isValidNumber(usage.inputTokens)
    || isValidNumber(usage.outputTokens)
    || isValidNumber(usage.cachedTokens);
  if (!hasTokens) return null;

  const candidates = [];
  const actualKey = normalizeModelKey(tool, actualModel);
  if (actualKey) candidates.push(`${tool}:${actualKey}`);
  const modelKey = normalizeModelKey(tool, model);
  if (modelKey && !candidates.includes(`${tool}:${modelKey}`)) candidates.push(`${tool}:${modelKey}`);

  let rate = null;
  for (const key of candidates) {
    if (Object.hasOwn(prices, key)) {
      rate = prices[key];
      break;
    }
  }
  if (!rate) return null;

  const input = isValidNumber(usage.inputTokens) ? usage.inputTokens : 0;
  const output = isValidNumber(usage.outputTokens) ? usage.outputTokens : 0;
  const cached = isValidNumber(usage.cachedTokens) ? usage.cachedTokens : 0;
  const cost = (input * rate.input + output * rate.output + cached * (rate.cached ?? 0)) / MTOK;
  return Math.round(cost * 1e8) / 1e8;
}

/**
 * Parse a `since` or `until` filter (YYYY-MM-DD in local time or ISO datetime) into an ISO string.
 * Throws Error on invalid input.
 */
export function parseUsageBound(raw, name, { endOfDay = false } = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${name} must be a YYYY-MM-DD date or ISO datetime`);
  const value = raw.trim();
  const dateOnly = DATE_ONLY_RE.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = endOfDay
      ? new Date(year, month - 1, day, 23, 59, 59, 999)
      : new Date(year, month - 1, day, 0, 0, 0, 0);
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
      throw new Error(`invalid ${name} date: ${raw}`);
    }
    return d.toISOString();
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${name} must be a YYYY-MM-DD date or ISO datetime`);
  return new Date(ms).toISOString();
}

/** Round a USD total cleanly to avoid binary floating-point artifacts. */
export function roundUsd(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e8) / 1e8;
}

/**
 * Format an aggregated usage cost (`{ cost_usd, unknown_cost_runs }`).
 * Distinguishes known costs from unknown (NULL) costs and never prints `$0` for unknown.
 */
export function formatUsageCost(usage, { decimals = 4, empty = '-' } = {}) {
  const cost = usage?.cost_usd;
  const hasCost = typeof cost === 'number' && Number.isFinite(cost);
  const unknown = Number(usage?.unknown_cost_runs ?? 0);
  const runLabel = unknown === 1 ? '1 run without price' : `${unknown} runs without price`;
  if (hasCost && unknown > 0) return `$${cost.toFixed(decimals)} (+${runLabel})`;
  if (hasCost) return `$${cost.toFixed(decimals)}`;
  if (unknown > 0) return `unknown (${runLabel})`;
  return empty;
}
