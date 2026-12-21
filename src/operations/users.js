/** User tokens and external identity management operations. */
import { localActor, validateIdentity, validateUserName } from '../auth.js';
import { notFound, schema, str } from './schema.js';

const userName = str('User name (1..80 characters, no spaces).');
const identityStr = str('External identity as "<provider>:<id>".');

function formatUserLine(user) {
  const identities = user.identities?.length ? `  identities: ${user.identities.join(', ')}` : '';
  return `${user.name}  ${user.created_at}${identities}\n`;
}

function formatUserWithToken(user) {
  return [`User: ${user.name}`, `Token (shown once — save it now): ${user.token}`, ''].join('\n');
}

export const USER_OPERATIONS = [
  {
    name: 'user.add', mcp: 'user_add', group: 'user',
    description: 'Create a user and generate a one-time API token (returned once).',
    inputSchema: schema({ name: userName }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    validate(a) { validateUserName(a.name); },
    http: { method: 'POST', path: '/api/users', status: 201 },
    cli: { words: 'user add', positionals: ['name'], format: formatUserWithToken },
    handler(ctx, a) { return ctx.store.createUser({ name: a.name }, ctx.nowIso); },
  },
  {
    name: 'user.list', mcp: 'user_list', group: 'user', view: 'list',
    description: 'List authenticated users and their mapped external identities (never returns tokens).',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/users' },
    cli: { words: 'user list', positionals: [], format: (users) => (users.length ? users.map(formatUserLine).join('') : 'No users.\n') },
    handler(ctx) { return ctx.store.listUsers(); },
  },
  {
    name: 'user.remove', mcp: 'user_remove', group: 'user',
    description: 'Remove a user and all of their mapped identities.',
    inputSchema: schema({ name: userName }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) { validateUserName(a.name); },
    http: { method: 'DELETE', path: '/api/users/:name', input: ([name]) => ({ name }) },
    cli: { words: 'user rm', positionals: ['name'], format: (r) => `${r.name} removed\n` },
    handler(ctx, a) {
      if (!ctx.store.getUser(a.name)) throw notFound(`user not found: ${a.name}`);
      ctx.store.removeUser(a.name);
      return { name: a.name, removed: true };
    },
  },
  {
    name: 'user.token_reset', mcp: 'user_token_reset', group: 'user',
    description: 'Generate a new API token for a user (invalidates the old token; returned once).',
    inputSchema: schema({ name: userName }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    validate(a) { validateUserName(a.name); },
    http: { method: 'POST', path: '/api/users/:name/token', input: ([name]) => ({ name }) },
    cli: { words: 'user token-reset', positionals: ['name'], format: formatUserWithToken },
    handler(ctx, a) {
      const reset = ctx.store.resetUserToken(a.name);
      if (!reset) throw notFound(`user not found: ${a.name}`);
      return reset;
    },
  },
  {
    name: 'user.identity_add', mcp: 'user_identity_add', group: 'user',
    description: 'Map an external identity (<provider>:<id>) to a user.',
    inputSchema: schema({ name: userName, identity: identityStr }, ['name', 'identity']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    validate(a) { validateUserName(a.name); validateIdentity(a.identity); },
    http: { method: 'POST', path: '/api/users/:name/identities', status: 201, input: ([name], _, body) => ({ ...body, name }) },
    cli: { words: 'user identity-add', positionals: ['name', 'identity'], format: formatUserLine },
    handler(ctx, a) { return ctx.store.addUserIdentity(a.name, a.identity, ctx.nowIso); },
  },
  {
    name: 'user.identity_remove', mcp: 'user_identity_remove', group: 'user',
    description: 'Remove a mapped external identity from a user.',
    inputSchema: schema({ name: userName, identity: identityStr }, ['name', 'identity']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) { validateUserName(a.name); validateIdentity(a.identity); },
    http: { method: 'DELETE', path: '/api/users/:name/identities/:identity', input: ([name, identity]) => ({ name, identity }) },
    cli: { words: 'user identity-remove', positionals: ['name', 'identity'], format: formatUserLine },
    handler(ctx, a) { return ctx.store.removeUserIdentity(a.name, a.identity); },
  },
  {
    name: 'whoami', mcp: 'whoami', group: 'system',
    description: 'Return the currently authenticated user and authentication source.',
    needsStore: false,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/whoami' },
    cli: { words: 'whoami', positionals: [], format: (me) => `${me.name} (auth: ${me.auth})\n` },
    handler(ctx) {
      const actor = ctx.actor ?? localActor(ctx.env);
      return { name: actor.name, identities: actor.identities ?? [], auth: actor.auth ?? 'local' };
    },
  },
];
