/** Skills: folders containing SKILL.md (front matter `name`, `description`, and body) plus optional supporting files. */
import fs from 'node:fs';
import path from 'node:path';

import { NAME_RE } from './config.js';
import { parseFrontMatter } from './frontmatter.js';
import { isDir, isFile } from './fsutil.js';

export const SKILL_FILE = 'SKILL.md';

function lstatSafe(target) {
  try { return fs.lstatSync(target); }
  catch { return null; }
}

function insideReal(realPath, realRoot) {
  return realPath.startsWith(`${realRoot}${path.sep}`);
}

/** Collect all supporting files inside a skill folder (excluding top-level SKILL.md), rejecting escaping symlinks. */
function collectSkillFiles(dir, realDir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (!prefix && entry === SKILL_FILE) continue;
    const full = path.join(dir, entry);
    const lstat = lstatSafe(full);
    if (!lstat) continue;
    let real;
    try { real = fs.realpathSync(full); }
    catch { throw new Error(`supporting file '${rel}' is a broken symlink`); }
    if (!insideReal(real, realDir)) {
      throw new Error(`supporting file '${rel}' escapes skill folder`);
    }
    const stat = fs.statSync(real);
    if (stat.isDirectory()) {
      results.push(...collectSkillFiles(full, realDir, rel));
    } else if (stat.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

/** Load and validate a single skill folder `<skillsDir>/<name>/SKILL.md`. */
export function loadSkill(name, skillsDir, { mod = null, modDir = null } = {}) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new Error(`invalid skill name: ${JSON.stringify(name)}`);
  }
  if (!isDir(skillsDir)) {
    throw new Error(`skill '${name}' not found (skills directory does not exist: ${skillsDir})`);
  }
  const realRoot = fs.realpathSync(skillsDir);
  const realModRoot = modDir ? fs.realpathSync(modDir) : null;
  if (realModRoot && realRoot !== realModRoot && !insideReal(realRoot, realModRoot)) {
    throw new Error(`skills directory escapes mod ${mod}`);
  }

  const dir = path.resolve(skillsDir, name);
  const relDir = path.relative(skillsDir, dir);
  if (!relDir || relDir === '..' || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) {
    throw new Error(`skill '${name}' escapes its root`);
  }
  const dirLstat = lstatSafe(dir);
  if (!dirLstat) throw new Error(`unknown skill: '${mod ? `${mod}/${name}` : name}'`);
  let realDir;
  try { realDir = fs.realpathSync(dir); }
  catch { throw new Error(`skill '${name}' escapes its root or is a broken symlink`); }
  if (!insideReal(realDir, realRoot) || (realModRoot && !insideReal(realDir, realModRoot))) {
    throw new Error(`skill '${name}' escapes its root`);
  }
  if (!isDir(realDir)) {
    throw new Error(`skill '${name}' is not a folder: ${dir}`);
  }

  const file = path.join(dir, SKILL_FILE);
  const fileLstat = lstatSafe(file);
  if (!fileLstat) throw new Error(`skill '${name}' is missing ${SKILL_FILE}`);
  let realFile;
  try { realFile = fs.realpathSync(file); }
  catch { throw new Error(`skill '${name}' ${SKILL_FILE} escapes its root or is a broken symlink`); }
  if (!insideReal(realFile, realDir) || !insideReal(realFile, realRoot) || (realModRoot && !insideReal(realFile, realModRoot))) {
    throw new Error(`skill '${name}' ${SKILL_FILE} escapes its root`);
  }
  if (!isFile(realFile)) {
    throw new Error(`skill '${name}' ${SKILL_FILE} is not a file`);
  }

  let parsed;
  try { parsed = parseFrontMatter(fs.readFileSync(realFile, 'utf8')); }
  catch (err) { throw new Error(`skill '${name}' has invalid front matter: ${err.message}`); }

  const { metadata, body } = parsed;
  if (typeof metadata.name !== 'string' || !NAME_RE.test(metadata.name)) {
    throw new Error(`skill '${name}' front matter has invalid name: ${JSON.stringify(metadata.name)}`);
  }
  if (metadata.name !== name) {
    throw new Error(`skill '${name}' front matter name '${metadata.name}' does not match folder name '${name}'`);
  }
  if (typeof metadata.description !== 'string' || !metadata.description.trim()) {
    throw new Error(`skill '${name}' front matter is missing description`);
  }

  let files;
  try { files = collectSkillFiles(dir, realDir); }
  catch (err) { throw new Error(`skill '${name}' ${err.message}`); }

  return {
    name: mod ? `${mod}/${name}` : name,
    shortName: name,
    description: metadata.description.trim(),
    source: mod ? `mod:${mod}` : 'workspace',
    mod,
    dir,
    path: file,
    body,
    files,
  };
}

/**
 * Resolve a skill name against workspace `skillsDir` first, then installed mods declaring `skills`.
 * Supports `<mod>/<skill>` qualification; unqualified hits in 2+ mods fail as ambiguous.
 */
export function resolveSkill(name, { skillsDir, mods = {} } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`invalid skill name: ${JSON.stringify(name)}`);
  }
  const parts = name.split('/');
  if (parts.length === 2) {
    const [mod, skillName] = parts;
    if (!NAME_RE.test(mod) || !NAME_RE.test(skillName)) {
      throw new Error(`invalid skill name: '${name}'`);
    }
    const entry = Object.hasOwn(mods ?? {}, mod) ? mods[mod] : null;
    if (!entry?.skillsDir) throw new Error(`unknown skill: '${name}'`);
    return loadSkill(skillName, entry.skillsDir, { mod, modDir: entry.dir });
  }
  if (parts.length !== 1 || !NAME_RE.test(name)) {
    throw new Error(`invalid skill name: '${name}'`);
  }

  if (skillsDir && isDir(skillsDir) && lstatSafe(path.join(skillsDir, name))) {
    return loadSkill(name, skillsDir);
  }
  const matches = Object.values(mods ?? {}).filter(
    (entry) => entry?.skillsDir && isDir(entry.skillsDir) && lstatSafe(path.join(entry.skillsDir, name)),
  );
  if (matches.length > 1) {
    throw new Error(`ambiguous skill '${name}': ${matches.map((entry) => `${entry.name}/${name}`).join(', ')}`);
  }
  if (matches.length === 1) {
    return loadSkill(name, matches[0].skillsDir, { mod: matches[0].name, modDir: matches[0].dir });
  }
  throw new Error(`unknown skill: '${name}'`);
}

/** Resolve one configured skill from a loaded config. */
export function loadConfiguredSkill(config, name) {
  return resolveSkill(name, { skillsDir: config.skillsDir, mods: config.mods });
}

/** Discover candidate skill folder entries across workspace `skillsDir` and installed mods. */
export function skillSources(config) {
  const entries = (dir) => {
    if (!dir || !isDir(dir)) return [];
    return fs.readdirSync(dir)
      .filter((entry) => NAME_RE.test(entry))
      .filter((entry) => {
        const st = lstatSafe(path.join(dir, entry));
        return st && (st.isDirectory() || st.isSymbolicLink());
      })
      .sort();
  };
  const sources = entries(config.skillsDir).map((name) => ({
    name,
    qualifiedName: name,
    dir: config.skillsDir,
    mod: null,
    modDir: null,
  }));
  for (const modEntry of Object.values(config.mods ?? {})) {
    if (!modEntry?.skillsDir) continue;
    for (const name of entries(modEntry.skillsDir)) {
      sources.push({
        name,
        qualifiedName: `${modEntry.name}/${name}`,
        dir: modEntry.skillsDir,
        mod: modEntry.name,
        modDir: modEntry.dir,
      });
    }
  }
  return sources;
}

/** Map canonical skill name -> sorted list of persona names referencing it. */
export function mapSkillPersonas(config) {
  const usage = new Map();
  const addUsage = (skillName, personaName) => {
    const list = usage.get(skillName) ?? [];
    if (!list.includes(personaName)) list.push(personaName);
    usage.set(skillName, list);
  };
  const scanDir = (dir, mod = null) => {
    if (!dir || !isDir(dir)) return;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.md') && NAME_RE.test(f.slice(0, -3)))) {
      const personaName = mod ? `${mod}/${file.slice(0, -3)}` : file.slice(0, -3);
      let metadata;
      try { ({ metadata } = parseFrontMatter(fs.readFileSync(path.join(dir, file), 'utf8'))); }
      catch { continue; }
      if (!Array.isArray(metadata.skills)) continue;
      for (const rawSkill of metadata.skills) {
        if (typeof rawSkill !== 'string' || !rawSkill.trim()) continue;
        try {
          const resolved = loadConfiguredSkill(config, rawSkill);
          addUsage(resolved.name, personaName);
        } catch {
          // If unresolved, still attach by raw name if it matches a source entry (e.g. broken SKILL.md).
          addUsage(rawSkill, personaName);
        }
      }
    }
  };
  scanDir(config.personasDir, null);
  for (const modEntry of Object.values(config.mods ?? {})) {
    if (modEntry?.personasDir) scanDir(modEntry.personasDir, modEntry.name);
  }
  for (const list of usage.values()) list.sort();
  return usage;
}

/** Sorted summaries of all skills for `skill_list`: {name, description, source, path, personas, error?}. */
export function listConfiguredSkills(config) {
  const usage = mapSkillPersonas(config);
  const out = skillSources(config).map((s) => {
    const skillPath = path.join(s.dir, s.name, SKILL_FILE);
    try {
      const loaded = loadSkill(s.name, s.dir, { mod: s.mod, modDir: s.modDir });
      return {
        name: loaded.name,
        description: loaded.description,
        source: loaded.source,
        path: loaded.path,
        personas: usage.get(loaded.name) ?? [],
      };
    } catch (err) {
      return {
        name: s.qualifiedName,
        description: '',
        source: s.mod ? `mod:${s.mod}` : 'workspace',
        path: skillPath,
        personas: usage.get(s.qualifiedName) ?? [],
        error: err.message,
      };
    }
  });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Detailed view of one skill for `skill_show`: {name, description, source, path, dir, files, personas, body}. */
export function showConfiguredSkill(config, name) {
  const loaded = loadConfiguredSkill(config, name);
  const usage = mapSkillPersonas(config);
  return {
    name: loaded.name,
    description: loaded.description,
    source: loaded.source,
    path: loaded.path,
    dir: loaded.dir,
    files: loaded.files,
    personas: usage.get(loaded.name) ?? [],
    body: loaded.body,
  };
}

/** Progressive-disclosure `# Skills` prompt section: names, descriptions, and absolute SKILL.md paths (no body). */
export function skillsSection(persona) {
  const skills = persona?.skills ?? [];
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description} (${s.path})`);
  return [
    '# Skills',
    '',
    'Before doing work that matches a skill description below, read its `SKILL.md` file (and any file it references inside its folder) and follow its instructions:',
    '',
    ...lines,
  ].join('\n');
}
