/** Skill inspection operations (shared across CLI, MCP, and HTTP). */
import { listConfiguredSkills, showConfiguredSkill } from '../skills.js';
import { badRequest, notFound, schema, str } from './schema.js';

function formatSkillList(skills) {
  if (!skills.length) return 'No skills.\n';
  const width = (key) => Math.max(...skills.map((s) => String(s[key] ?? '-').length));
  const [nw, sw] = [width('name'), width('source')];
  return `${skills.map((s) => {
    const usedBy = s.personas?.length ? `  personas=${s.personas.join(',')}` : '';
    const detail = s.error ? `  error: ${s.error}` : `  ${s.description}`;
    return `${s.name.padEnd(nw)}  ${s.source.padEnd(sw)}${usedBy}${detail}`.trimEnd();
  }).join('\n')}\n`;
}

function formatSkillShow(skill) {
  const lines = [
    `Name: ${skill.name}`,
    `Description: ${skill.description}`,
    `Source: ${skill.source}`,
    `Path: ${skill.path}`,
    `Personas: ${skill.personas?.length ? skill.personas.join(', ') : 'none'}`,
  ];
  if (skill.files?.length) lines.push(`Files: ${skill.files.join(', ')}`);
  if (skill.body) lines.push('', skill.body);
  return `${lines.join('\n')}\n`;
}

export const SKILL_OPERATIONS = [
  {
    name: 'skill.list',
    mcp: 'skill_list',
    group: 'skill',
    view: 'list',
    description: 'List available skills from skills_dir and installed mods, including personas using each skill.',
    needsStore: false,
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: { method: 'GET', path: '/api/skills' },
    cli: {
      words: 'skill list',
      positionals: [],
      format: formatSkillList,
    },
    handler: (ctx) => listConfiguredSkills(ctx.config),
  },
  {
    name: 'skill.show',
    mcp: 'skill_show',
    group: 'skill',
    view: 'detail',
    description: 'Show a skill, its SKILL.md body, supporting files, and personas using it.',
    needsStore: false,
    inputSchema: schema({
      name: str('Skill name (or <mod>/<skill>).'),
    }, ['name']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    http: {
      method: 'GET',
      path: '/api/skills/:name',
      paramPatterns: { name: '[^/]+(?:/[^/]+)?' },
    },
    cli: {
      words: 'skill show',
      positionals: ['name'],
      format: formatSkillShow,
    },
    handler(ctx, a) {
      try {
        return showConfiguredSkill(ctx.config, a.name);
      } catch (err) {
        if (/unknown skill|not found/.test(err.message)) throw notFound(err.message);
        throw badRequest(err.message);
      }
    },
  },
];
