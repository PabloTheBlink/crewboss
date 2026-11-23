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
export function loadPersona(name, personasDir, root) {
  if (!NAME_RE.test(name)) throw new Error(`invalid persona name: '${name}'`);
  const file = path.resolve(personasDir, `${name}.md`);
  if (!isFile(file)) throw new Error(`persona file not found: ${file}`);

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
    if (!isFile(path.resolve(root, skill))) throw new Error(`persona '${name}' skill file not found: ${skill}`);
  }

  const dir = metadata.dir ?? '.';
  if (typeof dir !== 'string' || !dir.trim()) throw new Error(`persona '${name}' invalid dir: ${JSON.stringify(dir)}`);

  const mode = metadata.mode ?? 'write';
  if (!PERSONA_MODES.includes(mode)) {
    throw new Error(`persona '${name}' front matter invalid mode: ${JSON.stringify(mode)} (expected read or write)`);
  }

  const toolList = (key) => {
    const list = metadata[key] ?? [];
    if (!Array.isArray(list) || !list.every((t) => typeof t === 'string' && t.trim())) {
      throw new Error(`persona '${name}' ${key} must be a list of names`);
    }
    return list;
  };
  const allowedTools = toolList('allowed_tools');
  const disallowedTools = toolList('disallowed_tools');

  return { name: personaName, size: metadata.size, mode, skills, dir, allowedTools, disallowedTools, body };
}

/** Prompt = preamble + persona body + each skill file + memory section (if any) + communication section (if any) + the task. */
export function buildPrompt(persona, task, root, preamble = '', memory = '', communication = '') {
  const parts = preamble.trim() ? [preamble.trim()] : [];
  parts.push(persona.body);
  for (const skill of persona.skills) parts.push(fs.readFileSync(path.resolve(root, skill), 'utf8'));
  if (memory.trim()) parts.push(memory.trim());
  if (communication.trim()) parts.push(communication.trim());
  parts.push(`# Task\n\n${task}`);
  return `${parts.join('\n\n')}\n`;
}
