/** Mod management operations (shared across CLI, MCP, and HTTP). */
import {
  addMod, formatAddReview, formatUpdateReview, installMods, listMods, removeMod, searchMods, updateMod,
} from '../mods.js';
import { badRequest, bool, conflict, notFound, num, schema, str } from './schema.js';

function mapModError(err) {
  const msg = err?.message ?? '';
  if (/is not configured$/.test(msg)) return notFound(msg);
  if (/already installed|another mod operation is running|has local changes|is used by ui|has enabled |not its configured commit/.test(msg)) {
    return conflict(msg);
  }
  if (/invalid |is not a folder|has no crewboss-mod\.json|is not valid JSON|must match|is missing/.test(msg)) {
    return badRequest(msg);
  }
  return err;
}

async function runMod(fn) {
  try { return await fn(); }
  catch (err) { throw mapModError(err); }
}

function formatModList(items) {
  return items.map((item) => `${item.name}  ${item.commit ?? '-'}  ${item.installed ? 'installed' : 'missing'}  ${item.source ?? '-'}  ${item.description}  tasks: ${item.enabledTasks.join(', ') || 'none'}  services: ${item.enabledServices.join(', ') || 'none'}  channels: ${item.enabledChannels.join(', ') || 'none'}\n`).join('');
}

function formatModSearch(items) {
  if (!items.length) return 'No mods found.\n';
  return items.map((item) => `${item.full_name}  ★${item.stars}  ${item.updated_at}  ${item.description.replace(/\s+/g, ' ')}  ${item.install_command}${item.installed ? '  [installed]' : ''}\n`).join('');
}

function formatModAdd(result, _input, ctx) {
  if (result.status === 'plan') return formatAddReview(result.review);
  if (result.status === 'cancelled') return 'Cancelled.\n';
  const review = result.review && !ctx?.alreadyReviewed ? formatAddReview(result.review) : '';
  return `${review}Installed ${result.name} at ${result.commit}.${result.team ? ` Imported team ${result.team}.` : ''} Tasks, services, channels, and memory providers are disabled. Enable tasks, services, and channels in mods.${result.name}.tasks, mods.${result.name}.services, and mods.${result.name}.channels, or memory with mods.${result.name}.memory, then run crewboss install.\n`;
}

function formatModUpdate(result, _input, ctx) {
  if (result.status === 'current') return `${result.name} is already at ${result.commit}.\n`;
  if (result.status === 'plan') return formatUpdateReview(result.review);
  if (result.status === 'cancelled') return 'Cancelled.\n';
  const review = result.review && !ctx?.alreadyReviewed ? formatUpdateReview(result.review) : '';
  return `${review}Updated ${result.name} to ${result.to}.\n`;
}

function formatModRemove(result) {
  if (result.status === 'plan') return `Remove mod ${result.name}${result.source ? ` (${result.source})` : ''}.\n`;
  if (result.status === 'cancelled') return 'Cancelled.\n';
  return `Removed ${result.name}.\n`;
}

function formatModInstall(results) {
  return results.map((item) => `${item.name}: ${item.status} ${item.commit ?? item.error}\n`).join('');
}

export const MOD_OPERATIONS = [
  {
    name: 'mod.list',
    mcp: 'mod_list',
    group: 'mod',
    view: 'list',
    role: 'owner',
    description: 'List configured mods and their installation status.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/mods' },
    cli: {
      words: 'mod list',
      positionals: [],
      format: formatModList,
    },
    handler: (ctx) => runMod(() => listMods(ctx.config, { lock: ctx.lock })),
  },
  {
    name: 'mod.search',
    mcp: 'mod_search',
    group: 'mod',
    view: 'list',
    role: 'owner',
    description: 'Search GitHub repositories tagged with crewboss-mod.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({
      query: str('Optional search query.'),
      limit: num('Maximum results, from 1 to 50.', { minimum: 1, maximum: 50 }),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    http: { method: 'GET', path: '/api/mods/search' },
    cli: {
      words: 'mod search',
      positionals: [],
      optionalPositionals: ['query'],
      format: formatModSearch,
    },
    handler: (ctx, a) => runMod(() => searchMods(
      ctx.config,
      { query: a.query ?? '', limit: a.limit ?? 20 },
      { fetch: ctx.fetch, env: ctx.env },
    )),
  },
  {
    name: 'mod.add',
    mcp: 'mod_add',
    group: 'mod',
    role: 'owner',
    description: 'Inspect or install a mod from a Git source; pass confirm: true to apply.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({
      source: str('Git source (github:owner/repo, HTTPS/SSH URL, or local directory).'),
      ref: str('Optional git ref or commit to pin.'),
      confirm: bool('Confirm installation; without confirm: true, returns the plan and makes no changes.'),
    }, ['source']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: { method: 'POST', path: '/api/mods' },
    cli: {
      words: 'mod add',
      positionals: ['source'],
      flagNames: { confirm: 'yes' },
      confirmPrompt: 'Install',
      format: formatModAdd,
    },
    handler: (ctx, a) => runMod(() => addMod(
      ctx.config,
      { source: a.source, ref: a.ref, confirm: a.confirm === true },
      { cwd: ctx.cwd ?? ctx.config.root, spawn: ctx.spawn, git: ctx.git, lock: ctx.lock, env: ctx.env },
    )),
  },
  {
    name: 'mod.update',
    mcp: 'mod_update',
    group: 'mod',
    role: 'owner',
    description: 'Inspect or update an installed mod to a newer commit; pass confirm: true to apply.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({
      name: str('Configured mod name.'),
      ref: str('Optional git ref or commit to update to.'),
      confirm: bool('Confirm update; without confirm: true, returns the plan and makes no changes.'),
    }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    http: {
      method: 'POST',
      path: '/api/mods/:name/update',
      input: ([name], _, body) => ({ ...body, name }),
    },
    cli: {
      words: 'mod update',
      positionals: ['name'],
      flagNames: { confirm: 'yes' },
      confirmPrompt: 'Update',
      format: formatModUpdate,
    },
    handler: (ctx, a) => runMod(() => updateMod(
      ctx.config,
      { name: a.name, ref: a.ref, confirm: a.confirm === true },
      { spawn: ctx.spawn, git: ctx.git, lock: ctx.lock, env: ctx.env },
    )),
  },
  {
    name: 'mod.remove',
    mcp: 'mod_remove',
    group: 'mod',
    role: 'owner',
    description: 'Inspect or remove a configured mod; pass confirm: true to apply.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({
      name: str('Configured mod name.'),
      confirm: bool('Confirm removal; without confirm: true, returns the plan and makes no changes.'),
    }, ['name']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'DELETE',
      path: '/api/mods/:name',
      input: ([name], query, body) => ({
        name,
        confirm: query.get('confirm') === 'true' || query.get('confirm') === '1' || body.confirm === true,
      }),
    },
    cli: {
      words: 'mod remove',
      positionals: ['name'],
      flagNames: { confirm: 'yes' },
      confirmPrompt: 'Remove',
      format: formatModRemove,
    },
    handler: (ctx, a) => runMod(() => removeMod(
      ctx.config,
      { name: a.name, confirm: a.confirm === true },
      { lock: ctx.lock },
    )),
  },
  {
    name: 'mod.install',
    mcp: 'mod_install',
    group: 'mod',
    role: 'owner',
    description: 'Clone missing configured mods and align existing checkouts to their pinned commits.',
    needsStore: false,
    skipMods: true,
    inputSchema: schema({}),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    http: { method: 'POST', path: '/api/mods/install' },
    cli: {
      words: 'mod install',
      positionals: [],
      exitCode: (results) => (results.some((item) => item.status === 'error') ? 1 : 0),
      format: formatModInstall,
    },
    handler: (ctx) => runMod(() => installMods(
      ctx.config,
      { cwd: ctx.cwd ?? ctx.config.root, spawn: ctx.spawn, git: ctx.git, lock: ctx.lock, stderr: ctx.stderr, env: ctx.env },
    )),
  },
];
