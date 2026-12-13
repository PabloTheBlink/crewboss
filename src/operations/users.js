/** User, role, API token, and external identity management operations (shared across CLI, MCP, and HTTP). */
import {
  localOwnerActor, ROLES, validateIdentity, validateRole, validateUserName,
} from '../auth.js';
import { conflict, notFound, schema, str } from './schema.js';

const userName = str('User name (1..80 characters, no spaces).');
const userRole = str('User role: read, operator, or owner.', { enum: ROLES });
const identityStr = str('External identity as "<provider>:<id>" (e.g. "proxy:alice" or "chat-main:12345").');

function formatUserLine(u) {
  const ids = u.identities?.length ? `  identities: ${u.identities.join(', ')}` : '';
  return `${u.name}  ${u.role.padEnd(8)}  ${u.created_at}${ids}\n`;
}

function formatUserWithToken(u) {
  return [
    `User: ${u.name} (${u.role})`,
    `Token (shown once — save it now): ${u.token}`,
    '',
  ].join('\n');
}

export const USER_OPERATIONS = [
  {
    name: 'user.add',
    mcp: 'user_add',
    group: 'user',
    role: 'owner',
    description: 'Create a user with a role and generate a one-time API token (returned once).',
    inputSchema: schema({ name: userName, role: userRole }, ['name', 'role']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
      validateRole(a.role);
    },
    http: { method: 'POST', path: '/api/users', status: 201 },
    cli: {
      words: 'user add',
      positionals: ['name'],
      format: formatUserWithToken,
    },
    handler(ctx, a) {
      return ctx.store.createUser({ name: a.name, role: a.role }, ctx.nowIso);
    },
  },
  {
    name: 'user.list',
    mcp: 'user_list',
    group: 'user',
    view: 'list',
    role: 'owner',
    description: 'List users, their roles, and their mapped external identities (never returns tokens).',
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/users' },
    cli: {
      words: 'user list',
      positionals: [],
      format: (users) => (users.length ? users.map(formatUserLine).join('') : 'No users.\n'),
    },
    handler(ctx) {
      return ctx.store.listUsers();
    },
  },
  {
    name: 'user.update',
    mcp: 'user_update',
    group: 'user',
    role: 'owner',
    description: 'Update an existing user role.',
    inputSchema: schema({ name: userName, role: userRole }, ['name', 'role']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
      validateRole(a.role);
    },
    http: {
      method: 'PATCH',
      path: '/api/users/:name',
      input: ([name], _, body) => ({ ...body, name }),
    },
    cli: {
      words: 'user update',
      positionals: ['name'],
      format: formatUserLine,
    },
    handler(ctx, a) {
      const existing = ctx.store.getUser(a.name);
      if (!existing) throw notFound(`user not found: ${a.name}`);
      if (existing.role === 'owner' && a.role !== 'owner') {
        const owners = ctx.store.listUsers().filter((u) => u.role === 'owner');
        if (owners.length <= 1) throw conflict('cannot demote the last owner');
      }
      return ctx.store.updateUser(a.name, { role: a.role });
    },
  },
  {
    name: 'user.remove',
    mcp: 'user_remove',
    group: 'user',
    role: 'owner',
    description: 'Remove a user and all of their mapped identities.',
    inputSchema: schema({ name: userName }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
    },
    http: {
      method: 'DELETE',
      path: '/api/users/:name',
      input: ([name]) => ({ name }),
    },
    cli: {
      words: 'user rm',
      positionals: ['name'],
      format: (r) => `${r.name} removed\n`,
    },
    handler(ctx, a) {
      const existing = ctx.store.getUser(a.name);
      if (!existing) throw notFound(`user not found: ${a.name}`);
      if (existing.role === 'owner') {
        const owners = ctx.store.listUsers().filter((u) => u.role === 'owner');
        if (owners.length <= 1) throw conflict('cannot remove the last owner');
      }
      ctx.store.removeUser(a.name);
      return { name: a.name, removed: true };
    },
  },
  {
    name: 'user.token_reset',
    mcp: 'user_token_reset',
    group: 'user',
    role: 'owner',
    description: 'Generate a new API token for an existing user (invalidates the old token; returned once).',
    inputSchema: schema({ name: userName }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
    },
    http: {
      method: 'POST',
      path: '/api/users/:name/token',
      input: ([name]) => ({ name }),
    },
    cli: {
      words: 'user token-reset',
      positionals: ['name'],
      format: formatUserWithToken,
    },
    handler(ctx, a) {
      const reset = ctx.store.resetUserToken(a.name);
      if (!reset) throw notFound(`user not found: ${a.name}`);
      return reset;
    },
  },
  {
    name: 'user.identity_add',
    mcp: 'user_identity_add',
    group: 'user',
    role: 'owner',
    description: 'Map an external identity ("<provider>:<id>") to a user.',
    inputSchema: schema({ name: userName, identity: identityStr }, ['name', 'identity']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
      validateIdentity(a.identity);
    },
    http: {
      method: 'POST',
      path: '/api/users/:name/identities',
      status: 201,
      input: ([name], _, body) => ({ ...body, name }),
    },
    cli: {
      words: 'user identity-add',
      positionals: ['name', 'identity'],
      format: formatUserLine,
    },
    handler(ctx, a) {
      try {
        return ctx.store.addUserIdentity(a.name, a.identity, ctx.nowIso);
      } catch (err) {
        if (/not found/.test(err.message)) throw notFound(err.message);
        if (/already mapped/.test(err.message)) throw conflict(err.message);
        throw err;
      }
    },
  },
  {
    name: 'user.identity_remove',
    mcp: 'user_identity_remove',
    group: 'user',
    role: 'owner',
    description: 'Remove a mapped external identity from a user.',
    inputSchema: schema({ name: userName, identity: identityStr }, ['name', 'identity']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    validate(a) {
      validateUserName(a.name);
      validateIdentity(a.identity);
    },
    http: {
      method: 'DELETE',
      path: '/api/users/:name/identities/:identity',
      input: ([name, identity]) => ({ name, identity }),
    },
    cli: {
      words: 'user identity-remove',
      positionals: ['name', 'identity'],
      format: formatUserLine,
    },
    handler(ctx, a) {
      try {
        return ctx.store.removeUserIdentity(a.name, a.identity);
      } catch (err) {
        if (/not found/.test(err.message)) throw notFound(err.message);
        throw err;
      }
    },
  },
  {
    name: 'whoami',
    mcp: 'whoami',
    group: 'system',
    role: 'read',
    description: 'Return the currently authenticated user, role, and authentication source.',
    needsStore: false,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/whoami' },
    cli: {
      words: 'whoami',
      positionals: [],
      format: (me) => `${me.name} (${me.role}, auth: ${me.auth})\n`,
    },
    handler(ctx) {
      const actor = ctx.actor ?? localOwnerActor(ctx.env);
      return {
        name: actor.name,
        role: actor.role,
        identities: actor.identities ?? [],
        auth: actor.auth ?? 'local',
      };
    },
  },
];
