/**
 * Shared parser for tool/approval pattern syntax (e.g. `Read`, `Edit`, `Bash`,
 * `Bash(git push:*)`, `Bash(npm test)`, `mcp__server__tool`) and instruction-based
 * approval prompt guidance for runners without native approval hooks.
 */
import { detectLanguage } from '../events.js';

const BASH_PARENS_RE = /^Bash\((.+)\)$/;
const TOOL_PARENS_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\((.+)\)$/;

/**
 * Normalize a Bash(...) inner spec into a glob (`git push *`) and command tokens (`['git', 'push']`).
 * Supports Claude Code's `prefix:*` form as well as space-separated `prefix *` and exact commands.
 */
function parseBashSpec(spec) {
  const trimmed = spec.trim();
  if (!trimmed || trimmed === '*' || trimmed === '*:*') {
    return { all: true, prefix: '', glob: '*', tokens: [] };
  }
  let normalized = trimmed;
  if (normalized.endsWith(':*')) {
    normalized = `${normalized.slice(0, -2).trimEnd()} *`;
  } else if (normalized.includes(':')) {
    normalized = normalized.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
  }
  const hasTrailingWildcard = normalized.endsWith(' *') || normalized.endsWith('*');
  const prefix = hasTrailingWildcard
    ? normalized.replace(/\s*\*+$/, '').trim()
    : normalized;
  if (!prefix) return { all: true, prefix: '', glob: '*', tokens: [] };
  const tokens = prefix.split(/\s+/).filter(Boolean);
  const glob = hasTrailingWildcard ? `${prefix} *` : prefix;
  return { all: false, prefix, glob, tokens };
}

/** Parse one tool/approval pattern into a normalized descriptor. */
export function parseToolPattern(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { kind: 'invalid', raw: text };
  if (text === 'Bash') return { kind: 'bash_all', raw: text };
  const bashMatch = BASH_PARENS_RE.exec(text);
  if (bashMatch) {
    const parsed = parseBashSpec(bashMatch[1]);
    if (parsed.all) return { kind: 'bash_all', raw: text };
    return {
      kind: 'bash_prefix',
      prefix: parsed.prefix,
      glob: parsed.glob,
      tokens: parsed.tokens,
      raw: text,
    };
  }
  if (text.startsWith('mcp__')) {
    return { kind: 'mcp_tool', tool: text, raw: text };
  }
  const toolMatch = TOOL_PARENS_RE.exec(text);
  if (toolMatch) {
    return { kind: 'tool', tool: toolMatch[1], arg: toolMatch[2].trim(), raw: text };
  }
  return { kind: 'tool', tool: text, arg: null, raw: text };
}

/** Merge global policy, persona, member, and task approval pattern lists (deduped, preserving order). */
export function mergeApprovalPatterns(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const trimmed = typeof item === 'string' ? item.trim() : '';
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/** Prompt section instructing agents on runners without native approval hooks to call `crewboss approval request`. */
export function approvalPromptSection(patterns = [], preamble = '') {
  if (!Array.isArray(patterns) || !patterns.length) return '';
  const list = patterns.map((p) => `- \`${p}\``).join('\n');
  if (detectLanguage(preamble) === 'es') {
    return [
      '# Aprobaciones obligatorias',
      '',
      'Antes de ejecutar cualquier acción que coincida con alguno de estos patrones, DEBES pedir aprobación a un operador con:',
      '`crewboss approval request "<acción>" --detail "<breve detalle>"`',
      '',
      'Patrones que requieren aprobación:',
      list,
      '',
      'Ejecuta la acción SOLO si la respuesta devuelve estado `approved`. Si devuelve `denied` o `pending`, no la ejecutes e informa de ello.',
      '',
    ].join('\n');
  }
  return [
    '# Required Approvals',
    '',
    'Before executing any action matching any of these patterns, you MUST request operator approval first with:',
    '`crewboss approval request "<action>" --detail "<brief detail>"`',
    '',
    'Patterns requiring approval:',
    list,
    '',
    'Proceed ONLY if the command returns status `approved`. If it returns `denied` or `pending`, do not execute the action and report that it was not approved.',
    '',
  ].join('\n');
}
