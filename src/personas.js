/** Agent personas: Markdown files with front matter and a body of instructions. */
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE, TIER_SIZES } from './config.js';
import { isFile } from './fsutil.js';

export const PERSONA_MODES = ['read', 'write'];

function unquote(value) {
  if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

/** Parse a small YAML-like front matter (scalars, booleans, lists). Returns {metadata, body}. */
export function parseFrontMatter(text) {
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') throw new Error('missing front matter');
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) throw new Error('unclosed front matter');

  const metadata = {};
  let listKey = null;
  for (const line of lines.slice(1, end)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    if (stripped.startsWith('- ') && listKey) {
      metadata[listKey].push(unquote(stripped.slice(2).trim()));
      continue;
    }
    listKey = null;
    const colon = stripped.indexOf(':');
    if (colon === -1) continue;
    const key = stripped.slice(0, colon).trim();
    const val = stripped.slice(colon + 1).trim();
    if (!val) {
      metadata[key] = [];
      listKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      metadata[key] = inner ? inner.split(',').map((item) => unquote(item.trim())) : [];
    } else {
      const scalar = unquote(val);
      const lower = scalar.toLowerCase();
      metadata[key] = lower === 'true' ? true : lower === 'false' ? false : scalar;
    }
  }
  return { metadata, body: lines.slice(end + 1).join('\n').trim() };
}

/** Load <personasDir>/<name>.md and validate its front matter and body. */
export function loadPersona(name, personasDir, root, { mod = null, skillsRoot = root, runMode = null } = {}) {
  if (!NAME_RE.test(name)) throw new Error(`invalid persona name: '${name}'`);
  const file = path.resolve(personasDir, `${name}.md`);
  if (!isFile(file)) throw new Error(`persona file not found: ${file}`);
  if (mod && !fs.realpathSync(file).startsWith(`${fs.realpathSync(skillsRoot)}${path.sep}`)) {
    throw new Error(`persona '${name}' file must stay inside mod ${mod}`);
  }

  let parsed;
  try {
    parsed = parseFrontMatter(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`persona '${name}' has no front matter; cannot be used as an executing agent`);
  }
  const { metadata, body } = parsed;
  if (!body) throw new Error(`persona '${name}' body is empty`);

  const personaName = metadata.name;
  if (typeof personaName !== 'string' || !NAME_RE.test(personaName)) {
    throw new Error(`persona '${name}' front matter invalid name: ${JSON.stringify(personaName)}`);
  }
  if (!TIER_SIZES.includes(metadata.size)) {
    throw new Error(`persona '${name}' front matter invalid size: ${JSON.stringify(metadata.size)}`);
  }

  const skills = metadata.skills ?? [];
  if (!Array.isArray(skills)) throw new Error(`persona '${name}' front matter skills must be a list`);
  for (const skill of skills) {
    if (typeof skill !== 'string' || !skill.trim()) throw new Error(`persona '${name}' invalid skill path: ${JSON.stringify(skill)}`);
    const skillPath = path.resolve(skillsRoot, skill);
    if (!isFile(skillPath)) throw new Error(`persona '${name}' skill file not found: ${skill}`);
    if (mod) {
      const relative = path.relative(skillsRoot, skillPath);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
          || !fs.realpathSync(skillPath).startsWith(`${fs.realpathSync(skillsRoot)}${path.sep}`)) {
        throw new Error(`persona '${name}' skill must stay inside mod ${mod}: ${skill}`);
      }
    }
  }

  const mode = metadata.mode ?? 'write';
  if (!PERSONA_MODES.includes(mode)) {
    throw new Error(`persona '${name}' front matter invalid mode: ${JSON.stringify(mode)} (expected read or write)`);
  }

  // Read-only personas ignore preflight entirely, including malformed declarations.
  const preflightMode = runMode ?? mode;
  const preflight = preflightMode === 'read' ? [] : metadata.preflight ?? [];
  if (preflightMode !== 'read') {
    if (!Array.isArray(preflight)) throw new Error(`persona '${name}' front matter preflight must be a list`);
    for (const rule of preflight) {
      if (typeof rule !== 'string' || !rule.trim()) throw new Error(`persona '${name}' invalid preflight path: ${JSON.stringify(rule)}`);
      const rulePath = path.resolve(skillsRoot, rule);
      if (!isFile(rulePath)) throw new Error(`persona '${name}' preflight file not found: ${rule}`);
      if (mod) {
        const relative = path.relative(skillsRoot, rulePath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
            || !fs.realpathSync(rulePath).startsWith(`${fs.realpathSync(skillsRoot)}${path.sep}`)) {
          throw new Error(`persona '${name}' preflight file must stay inside mod ${mod}: ${rule}`);
        }
      }
    }
  }

  const dir = metadata.dir ?? '.';
  if (typeof dir !== 'string' || !dir.trim()) throw new Error(`persona '${name}' invalid dir: ${JSON.stringify(dir)}`);

  const toolList = (key) => {
    const list = metadata[key] ?? [];
    if (!Array.isArray(list) || !list.every((t) => typeof t === 'string' && t.trim())) {
      throw new Error(`persona '${name}' ${key} must be a list of names`);
    }
    return list;
  };
  const allowedTools = toolList('allowed_tools');
  const disallowedTools = toolList('disallowed_tools');
  const approval = toolList('approval');

  return { name: mod ? `${mod}/${name}` : personaName, mod, skillsRoot, size: metadata.size, mode, skills, preflight, dir, allowedTools, disallowedTools, approval, body };
}

/** Replace a persona file's body, keeping its front matter block exactly as it was. */
export function writePersonaBody(file, newBody) {
  const original = fs.readFileSync(file, 'utf8');
  const lines = original.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') throw new Error('missing front matter');
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) throw new Error('unclosed front matter');
  const frontMatter = lines.slice(0, end + 1).join('\n');
  fs.writeFileSync(file, `${frontMatter}\n\n${newBody.trim()}\n`, 'utf8');
}

/** Workspace personas win unqualified lookups; mod personas can always be qualified. */
export function loadConfiguredPersona(config, name, { runMode = null } = {}) {
  const parts = name.split('/');
  if (parts.length === 2) {
    const [mod, persona] = parts;
    const entry = Object.hasOwn(config.mods ?? {}, mod) ? config.mods[mod] : null;
    if (!entry?.personasDir) throw new Error(`mod persona not found: ${name}`);
    return loadPersona(persona, entry.personasDir, config.root, { mod, skillsRoot: entry.dir, runMode });
  }
  if (!NAME_RE.test(name)) throw new Error(`invalid persona name: '${name}'`);
  if (isFile(path.join(config.personasDir, `${name}.md`))) return loadPersona(name, config.personasDir, config.root, { runMode });
  const matches = Object.values(config.mods ?? {}).filter((entry) => entry.personasDir && isFile(path.join(entry.personasDir, `${name}.md`)));
  if (matches.length > 1) throw new Error(`ambiguous persona '${name}': ${matches.map((entry) => `${entry.name}/${name}`).join(', ')}`);
  if (matches.length) return loadPersona(name, matches[0].personasDir, config.root, { mod: matches[0].name, skillsRoot: matches[0].dir, runMode });
  return loadPersona(name, config.personasDir, config.root, { runMode });
}

/** Every persona file of the workspace and the mods (mod personas included even if shadowed). */
function personaSources(config) {
  const files = (dir) => fs.readdirSync(dir).filter((file) => file.endsWith('.md') && NAME_RE.test(file.slice(0, -3)));
  const sources = files(config.personasDir).map((file) => ({ name: file.slice(0, -3), dir: config.personasDir, mod: null, skillsRoot: config.root }));
  for (const entry of Object.values(config.mods ?? {})) {
    if (!entry.personasDir) continue;
    for (const file of files(entry.personasDir)) {
      sources.push({ name: file.slice(0, -3), dir: entry.personasDir, mod: entry.name, skillsRoot: entry.dir });
    }
  }
  return sources;
}

/** List each mod persona by its qualified name, including shadowed ones. */
export function listConfiguredPersonas(config) {
  return personaSources(config).map((s) => loadPersona(s.name, s.dir, config.root, { mod: s.mod, skillsRoot: s.skillsRoot }));
}

const DESCRIPTION_MAX = 120;

/** First non-empty line of a persona body, cut to about 120 characters. */
function describeBody(body) {
  const line = (body ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > DESCRIPTION_MAX ? `${line.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : line;
}

/**
 * Sorted summaries of every persona for clients: {name, mod, mode, size, dir, description}.
 * A persona that fails to load does not stop the listing: it appears with an `error` instead.
 */
export function describeConfiguredPersonas(config) {
  const out = personaSources(config).map((s) => {
    try {
      const p = loadPersona(s.name, s.dir, config.root, { mod: s.mod, skillsRoot: s.skillsRoot });
      return { name: p.name, mod: p.mod, mode: p.mode, size: p.size, dir: p.dir, description: describeBody(p.body) };
    } catch (err) {
      return { name: s.mod ? `${s.mod}/${s.name}` : s.name, mod: s.mod, mode: null, size: null, dir: null, description: '', error: err.message };
    }
  });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Prompt = preamble + persona body + each skill file + memory section (if any) + communication section (if any) + the task. */
export function buildPrompt(persona, task, root, preamble = '', memory = '', communication = '', mode = persona.mode) {
  const parts = preamble.trim() ? [preamble.trim()] : [];
  if (persona.body?.trim()) parts.push(persona.body);
  if (mode === 'write' && persona.preflight?.length) {
    const rules = persona.preflight.map((rule) => `## ${rule}\n\n${fs.readFileSync(path.resolve(persona.skillsRoot ?? root, rule), 'utf8').trim()}`);
    parts.push(`# Before you edit\n\nRead and follow these rules before changing files:\n\n${rules.join('\n\n')}\n\nBefore changing any file, send \`crewboss notify --kind note "PLAN: ..."\` naming the exact existing files and functions you will extend, or the new file and why nothing existing fits. If a rule conflicts with the task, or you cannot name what your change extends, send \`crewboss notify --kind question\` and wait for the answer via \`crewboss inbox\` instead of guessing.`);
  }
  for (const skill of persona.skills) parts.push(fs.readFileSync(path.resolve(persona.skillsRoot ?? root, skill), 'utf8'));
  if (memory.trim()) parts.push(memory.trim());
  if (communication.trim()) parts.push(communication.trim());
  parts.push(`# Task\n\n${task}`);
  return `${parts.join('\n\n')}\n`;
}
