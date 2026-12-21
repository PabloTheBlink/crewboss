/**
 * Memory notes with a scope: `global`, `persona:<name>`, `project:<id>`,
 * `task:<id>`, `team:<id>`, or `member:<id>`. Prompts get the newest notes of their scopes under "# Memory".
 */
import { NAME_RE } from './config.js';

export const DEFAULT_MEMORY_MAX_BYTES = 8192;
const OVER_LIMIT_HINT = 'Memory is over its limit: merge duplicate or outdated notes with `crewboss memory rm <id>` and `crewboss memory add` (keep RULE/PREFERENCE/APPROVED/DENIED notes).';
/** How many recent notes are considered for a prompt before the byte cap applies. */
const PROMPT_CANDIDATES = 500;

/** The unified durable-note convention: a note (or incoming message) starting with one of these is a standing rule. */
export const DURABLE_PREFIXES = ['RULE:', 'PREFERENCE:', 'APPROVED:', 'DENIED:'];
export const isDurableNote = (text) => DURABLE_PREFIXES.some((prefix) => text.startsWith(prefix));

export function isValidScope(scope) {
  if (typeof scope !== 'string') return false;
  if (scope === 'global') return true;
  const colon = scope.indexOf(':');
  if (colon === -1) return false;
  const kind = scope.slice(0, colon);
  const value = scope.slice(colon + 1);
  if (kind === 'persona') return NAME_RE.test(value) || value.split('/').length === 2 && value.split('/').every((part) => NAME_RE.test(part));
  if (kind === 'task') return /^[a-f0-9]{8}$/.test(value);
  if (kind === 'team') return /^[a-f0-9]{8}$/.test(value);
  if (kind === 'member') return /^[a-f0-9]{8}$/.test(value);
  if (kind === 'project') return value.trim() !== '' && !/[\r\n]/.test(value);
  return false;
}

export const agentScopes = (personaName) => ['global', `persona:${personaName}`];
export const taskMemoryScopes = (task, { member = null, team = null, personaName = null } = {}) => [
  'global',
  `task:${task.id}`,
  ...(member ? [`member:${member.id}`] : []),
  ...(team ? [`team:${team.id}`] : []),
  ...(personaName ? [`persona:${personaName}`] : []),
  ...(task.project ? [`project:${task.project}`] : []),
];
/** Scopes a recurring task report may write to: its own task and its project (if any). */
export const taskReportScopes = (task) => [
  `task:${task.id}`,
  ...(task.project ? [`project:${task.project}`] : []),
];

/**
 * The "# Memory" section with the newest notes of `scopes` whose lines fit in
 * maxBytes, or '' when there are none. maxBytes = 0 excludes ordinary notes.
 * Durable notes (RULE:, PREFERENCE:, APPROVED:, DENIED:) are always included
 * first, ahead of other notes, so they survive both the byte and recent-note caps.
 */
export function memorySection(store, scopes, maxBytes = DEFAULT_MEMORY_MAX_BYTES, { onError = (err) => process.stderr.write(`crewboss: could not load memory: ${err.message}\n`) } = {}) {
  const lines = [];
  let used = 0;
  let dropped = false;
  const render = (durable, normal) => {
    for (const note of [...durable, ...normal]) {
      const line = `- [${note.scope}] ${note.text.replace(/\s*\n\s*/g, ' ')}`;
      const size = Buffer.byteLength(`${line}\n`, 'utf8');
      if (!isDurableNote(note.text) && used + size > maxBytes) { dropped = true; break; }
      lines.push(line);
      used += size;
    }
    return lines.length || dropped ? `# Memory\n\n${lines.length ? `${lines.join('\n')}\n` : ''}${dropped ? `${OVER_LIMIT_HINT}\n` : ''}` : '';
  };
  try {
    const durableResult = store.listDurableMemory({ scopes });
    const normalResult = maxBytes ? store.listMemory({ scopes, limit: PROMPT_CANDIDATES }) : [];
    if (durableResult?.then || normalResult?.then) {
      return Promise.all([durableResult, normalResult]).then(([durable, normal]) => render(durable, normal.filter((note) => !isDurableNote(note.text))))
        .catch((err) => { onError(err); return ''; });
    }
    return render(durableResult, normalResult.filter((note) => !isDurableNote(note.text)));
  } catch (err) {
    onError(err);
    return '';
  }
}
