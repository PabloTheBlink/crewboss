/**
 * Memory notes with a scope: `global`, `persona:<name>`, `project:<id>` or
 * `routine:<name>`. Prompts get the newest notes of their scopes under "# Memory".
 */
import { NAME_RE } from './config.js';
import { openStore } from './store.js';

export const MEMORY_ACTIONS = ['add', 'list', 'search', 'rm'];
export const DEFAULT_MEMORY_MAX_BYTES = 8192;
const OVER_LIMIT_HINT = 'Memory is over its limit: merge duplicate or outdated notes with `crewboss memory rm <id>` and `crewboss memory add` (keep APPROVED/DENIED/PREFERENCE notes).';
/** How many recent notes are considered for a prompt before the byte cap applies. */
const PROMPT_CANDIDATES = 500;

export function isValidScope(scope) {
  if (typeof scope !== 'string') return false;
  if (scope === 'global') return true;
  const colon = scope.indexOf(':');
  if (colon === -1) return false;
  const kind = scope.slice(0, colon);
  const value = scope.slice(colon + 1);
  if (kind === 'persona') return NAME_RE.test(value) || value.split('/').length === 2 && value.split('/').every((part) => NAME_RE.test(part));
  if (kind === 'routine') return NAME_RE.test(value);
  if (kind === 'duty') return /^[a-f0-9]{8}$/.test(value);
  if (kind === 'dot') return /^[a-f0-9]{8}$/.test(value);
  if (kind === 'project') return value.trim() !== '' && !/[\r\n]/.test(value);
  return false;
}

export const agentScopes = (personaName) => ['global', `persona:${personaName}`];
export const routineScopes = (routine) => ['global', `routine:${routine.name}`, `project:${routine.project}`];
/** Scopes a routine report may write to: its own routine and its project. */
export const routineReportScopes = (routine) => [`routine:${routine.name}`, `project:${routine.project}`];

/**
 * The "# Memory" section with the newest notes of `scopes` whose lines fit in
 * maxBytes, or '' when there are none (or maxBytes is 0).
 */
export function memorySection(store, scopes, maxBytes = DEFAULT_MEMORY_MAX_BYTES) {
  if (!maxBytes) return '';
  const lines = [];
  let used = 0;
  let dropped = false;
  for (const note of store.listMemory({ scopes, limit: PROMPT_CANDIDATES })) {
    const line = `- [${note.scope}] ${note.text.replace(/\s*\n\s*/g, ' ')}`;
    const size = Buffer.byteLength(`${line}\n`, 'utf8');
    if (used + size > maxBytes) { dropped = true; break; }
    lines.push(line);
    used += size;
  }
  return lines.length || dropped ? `# Memory\n\n${lines.length ? `${lines.join('\n')}\n` : ''}${dropped ? `${OVER_LIMIT_HINT}\n` : ''}` : '';
}

function formatNote(note) {
  return `#${note.id} [${note.scope}] ${note.text} (${note.author || 'anonymous'}, ${note.created_at})`;
}

/** Run one memory action. Resolves with the exit code; a missing note is an error. */
export async function runMemoryCommand(config, action, args, { store = undefined, stdout = process.stdout, env = process.env } = {}) {
  const db = store ?? openStore(config.root);
  try {
    const print = (value, text) => stdout.write(args.json ? `${JSON.stringify(value, null, 2)}\n` : text);
    const scopes = args.scope ? [args.scope] : null;
    const limit = args.limit === undefined ? undefined : Number(args.limit);
    if (action === 'add') {
      const note = db.addMemory({ scope: args.scope ?? 'global', text: args.text, author: args.author ?? env.USER ?? '' });
      print(note, `${note.id}\n`);
      return 0;
    }
    if (action === 'list' || action === 'search') {
      const notes = action === 'list'
        ? db.listMemory({ scopes, ...(limit ? { limit } : {}) })
        : db.searchMemory(args.query, { scopes, ...(limit ? { limit } : {}) });
      print(notes, notes.length ? `${notes.map(formatNote).join('\n')}\n` : 'No notes.\n');
      return 0;
    }
    if (action === 'rm') {
      if (!db.removeMemory(Number(args.id))) throw new Error(`memory note not found: ${args.id}`);
      print({ id: Number(args.id), removed: true }, `removed #${args.id}\n`);
      return 0;
    }
    throw new Error(`unknown memory action: ${action}`);
  } finally {
    if (!store) db.close();
  }
}
