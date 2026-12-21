/** Scoped memory note operations. */
import { isValidMemoryId, limit, memoryId, notFound, parseIntParam, schema, scope, str, text } from './schema.js';

function formatNote(note) {
  return `#${note.id} [${note.scope}] ${note.text} (${note.author || 'anonymous'}, ${note.created_at})`;
}

export const MEMORY_OPERATIONS = [
  {
    name: 'memory.add',
    mcp: 'memory_add',
    group: 'memory',
    description: 'Add a scoped memory note.',
    inputSchema: schema({ text, scope, author: str('Note author.') }, ['text']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    http: {
      method: 'POST',
      path: '/api/memory',
      status: 201,
      input: (_, __, body, ctx) => ({
        ...body,
        ...(typeof body.text === 'string' ? { text: body.text.trim() } : {}),
        ...(body.author === undefined && ctx?.actor?.authenticated ? { author: ctx.actor.name } : {}),
      }),
    },
    cli: {
      words: 'memory add',
      positionals: ['text'],
      format: (note) => `${note.id}\n`,
    },
    handler: (ctx, a) => ctx.store.addMemory({
      scope: a.scope ?? 'global',
      text: a.text,
      author: a.author ?? (ctx.actor?.authenticated ? ctx.actor.name : (ctx.env?.USER ?? '')),
    }),
  },
  {
    name: 'memory.get',
    mcp: 'memory_get',
    group: 'memory',
    description: 'Get one memory note by opaque ID.',
    inputSchema: schema({ id: memoryId }, ['id']),
    validate: (a) => { if (!isValidMemoryId(a.id)) throw new Error('id must be a positive integer or UUID'); },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/memory/:id',
      paramPatterns: { id: '[^/]+' },
      input: ([noteId]) => ({ id: /^[0-9]+$/.test(noteId) ? parseIntParam(noteId, 'id') : noteId }),
    },
    cli: { words: 'memory get', positionals: ['id'], format: (note) => `${JSON.stringify(note, null, 2)}\n` },
    async handler(ctx, a) {
      const note = await ctx.store.getMemory(a.id);
      if (!note) throw notFound(`memory note not found: ${a.id}`);
      return note;
    },
  },
  {
    name: 'memory.list',
    mcp: 'memory_list',
    group: 'memory',
    view: 'list',
    description: 'List memory notes.',
    inputSchema: schema({ scope, limit }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/memory',
      // Preserve GET /api/memory?q=... as an entry point to memory.search.
      dispatch(params, query) {
        const q = query.get('q');
        if (q && q.trim()) {
          const input = { query: q };
          if (query.get('scope') !== null) input.scope = query.get('scope');
          if (query.get('limit') !== null) input.limit = parseIntParam(query.get('limit'), 'limit');
          return { mcp: 'memory_search', input };
        }
        return null;
      },
    },
    cli: {
      words: 'memory list',
      positionals: [],
      format: (notes) => (notes.length ? `${notes.map(formatNote).join('\n')}\n` : 'No notes.\n'),
    },
    handler: (ctx, a) => ctx.store.listMemory({ scopes: a.scope ? [a.scope] : null, limit: a.limit ?? 50 }),
  },
  {
    name: 'memory.search',
    mcp: 'memory_search',
    group: 'memory',
    view: 'list',
    description: 'Search memory notes.',
    inputSchema: schema({ query: text, scope, limit }, ['query']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/memory/search',
      input: (_, query) => {
        const out = {};
        const q = query.get('query') ?? query.get('q');
        if (q !== null) out.query = q;
        if (query.get('scope') !== null) out.scope = query.get('scope');
        if (query.get('limit') !== null) out.limit = parseIntParam(query.get('limit'), 'limit');
        return out;
      },
    },
    cli: {
      words: 'memory search',
      positionals: ['query'],
      format: (notes) => (notes.length ? `${notes.map(formatNote).join('\n')}\n` : 'No notes.\n'),
    },
    handler: (ctx, a) => ctx.store.searchMemory(a.query, { scopes: a.scope ? [a.scope] : null, limit: a.limit ?? 20 }),
  },
  {
    name: 'memory.remove',
    mcp: 'memory_remove',
    group: 'memory',
    description: 'Delete a memory note.',
    inputSchema: schema({ id: memoryId }, ['id']),
    validate: (a) => { if (!isValidMemoryId(a.id)) throw new Error('id must be a positive integer or UUID'); },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'DELETE',
      path: '/api/memory/:id',
      paramPatterns: { id: '(?:[0-9]+|[0-9a-fA-F-]{36})' },
      input: ([noteId]) => ({ id: /^[0-9]+$/.test(noteId) ? parseIntParam(noteId, 'id') : noteId }),
    },
    cli: {
      words: 'memory rm',
      positionals: ['id'],
      format: ({ id: noteId }) => `removed #${noteId}\n`,
    },
    async handler(ctx, a) {
      if (!await ctx.store.removeMemory(a.id)) throw notFound(`memory note not found: ${a.id}`);
      return { id: a.id, removed: true };
    },
  },
];
