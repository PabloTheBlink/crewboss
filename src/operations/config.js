/** Configuration inspection and validated atomic update operations. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from '../config.js';
import { ConfigError } from '../errors.js';
import { badRequest, prop, schema } from './schema.js';

function resolvedSummary(config, configPath = config.path) {
  return {
    path: configPath,
    root: config.root,
    skills_dir: config.skillsDir,
    server: config.server,
    coordinator_team: config.policy?.coordinatorTeam ?? null,
    mods: Object.keys(config.mods ?? {}),
    uis: (config.uis ?? []).map((u) => ({
      mod: u.mod,
      name: u.name,
      description: u.description,
      path: u.path,
    })),
    services: (config.services ?? []).map((s) => ({ name: s.name, mod: s.mod, command: s.command })),
    channels: (config.channels ?? []).map((c) => ({ name: c.name, mod: c.mod, command: c.command })),
    tasks: (config.tasks ?? []).map((t) => ({
      name: t.name,
      member: t.member,
      team: t.team ?? null,
      source: t.mod ? `mod:${t.mod}` : 'config',
      enabled: t.enabled,
    })),
  };
}

function readRawConfig(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function formatConfig(result) {
  const r = result.resolved;
  const lines = [
    `Config: ${r.path}`,
    `Root: ${r.root}`,
    `Skills: ${r.skills_dir}`,
    `Server: ${r.server.host}:${r.server.port}${r.server.public_url ? ` (${r.server.public_url})` : ''}`,
    `Mods: ${r.mods.length ? r.mods.join(', ') : 'none'}`,
    `Mod UIs: ${r.uis.length ? r.uis.map((u) => `${u.mod} (${u.path})`).join(', ') : 'none'}`,
    `Services: ${r.services.length ? r.services.map((s) => s.name).join(', ') : 'none'}`,
    `Channels: ${r.channels.length ? r.channels.map((c) => c.name).join(', ') : 'none'}`,
    `Tasks: ${r.tasks.length ? r.tasks.map((t) => t.name).join(', ') : 'none'}`,
  ];
  return `${lines.join('\n')}\n`;
}

export const CONFIG_OPERATIONS = [
  {
    name: 'config.get',
    mcp: 'config_get',
    group: 'config',
    view: 'detail',
    description: 'Read raw crewboss.json and its resolved summary.',
    needsStore: false,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/config' },
    cli: {
      words: 'config get',
      positionals: [],
      format: formatConfig,
    },
    handler(ctx) {
      const raw = readRawConfig(ctx.config.path);
      return { raw, resolved: resolvedSummary(ctx.config) };
    },
  },
  {
    name: 'config.set',
    mcp: 'config_set',
    group: 'config',
    role: 'owner',
    description: 'Validate and atomically replace crewboss.json with a full JSON config object.',
    needsStore: false,
    inputSchema: schema({
      config: prop('object', 'Full crewboss.json configuration object.'),
    }, ['config']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'PUT', path: '/api/config' },
    cli: {
      words: 'config set',
      positionals: ['config'],
      format: (result) => `Updated ${result.resolved.path}\n`,
    },
    handler(ctx, a) {
      const target = ctx.config.path;
      const dir = path.dirname(target);
      const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      const formatted = `${JSON.stringify(a.config, null, 2)}\n`;
      const mode = fs.existsSync(target) ? fs.statSync(target).mode : 0o644;
      let loaded;
      try {
        fs.writeFileSync(tmp, formatted, { encoding: 'utf8', mode });
        try {
          loaded = loadConfig(tmp);
        } catch (err) {
          if (err instanceof ConfigError) throw badRequest(err.message);
          throw err;
        }
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      return { raw: readRawConfig(target), resolved: resolvedSummary(loaded, target) };
    },
  },
];
