/**
 * Export a team (its members, their roles as persona files, referenced skills, recurring tasks,
 * watches, and optionally memory) to a mod-format folder, and import such a folder back into a
 * workspace. `team.json` inside the folder is the source of truth for `team import`;
 * `crewboss-mod.json` also lets the mod installer import the team after installing the folder.
 */
import fs from 'node:fs';
import path from 'node:path';

import { MEMBER_NAME_RE, NAME_RE } from './config.js';
import { StoreError } from './errors.js';
import { parseFrontMatter, rewriteFrontMatterList, rewriteFrontMatterScalar } from './frontmatter.js';
import { isDir, isFile } from './fsutil.js';
import { loadConfiguredSkill, loadSkill, SKILL_FILE } from './skills.js';

function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug && NAME_RE.test(slug) ? slug : `team-${Date.now()}`;
}

function walkTree(dir, realRoot = fs.realpathSync(dir), prefix = '') {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    let real;
    try { real = fs.realpathSync(full); }
    catch { throw new StoreError(`broken symlink in folder: ${rel}`); }
    if (!real.startsWith(`${realRoot}${path.sep}`)) {
      throw new StoreError(`path escapes folder: ${rel}`);
    }
    const stat = fs.statSync(real);
    if (stat.isDirectory()) {
      entries.push({ rel, type: 'dir', real });
      entries.push(...walkTree(full, realRoot, rel));
    } else if (stat.isFile()) {
      entries.push({ rel, type: 'file', real });
    }
  }
  return entries;
}

function copyDirSafe(srcDir, destDir) {
  const entries = walkTree(srcDir);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of entries) {
    const target = path.join(destDir, entry.rel);
    if (entry.type === 'dir') {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(entry.real, target);
    }
  }
}

function dirsEqual(dirA, dirB) {
  if (!isDir(dirA) || !isDir(dirB)) return false;
  let treeA;
  let treeB;
  try {
    treeA = walkTree(dirA);
    treeB = walkTree(dirB);
  } catch {
    return false;
  }
  if (treeA.length !== treeB.length) return false;
  for (let i = 0; i < treeA.length; i += 1) {
    if (treeA[i].rel !== treeB[i].rel || treeA[i].type !== treeB[i].type) return false;
    if (treeA[i].type === 'file' && !fs.readFileSync(treeA[i].real).equals(fs.readFileSync(treeB[i].real))) {
      return false;
    }
  }
  return true;
}

const TASK_FIELDS = [
  'name', 'goal', 'status', 'recurrence', 'schedule', 'every_minutes', 'persona', 'mode', 'size', 'tool', 'model', 'effort',
  'collect', 'collect_timeout_minutes', 'project', 'timeout_minutes', 'deep_size', 'deep_allow_paid', 'deep_max_per_hour',
  'allowed_tools', 'disallowed_tools', 'approval',
];

/** Write `<dir>/team.json`, `<dir>/crewboss-mod.json`, role personas, skills, prompt files, and optional memory.json. */
export function exportTeam(config, db, team, { dir = null, withMemory = false } = {}) {
  const slug = slugify(team.name);
  const targetDir = path.resolve(config.root, dir ?? path.join('exports', slug));
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length) {
    throw new StoreError(`export directory is not empty: ${targetDir}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const members = db.listMembers({ teamId: team.id });
  const exportedRoles = new Set();
  const roleNames = new Map();
  const exportedSkillsByDir = new Map();
  const usedSkillNames = new Set();

  for (const member of members) {
    if (!member.role || exportedRoles.has(member.role)) continue;
    const [modName, roleName] = member.role.includes('/') ? member.role.split('/') : [null, member.role];
    const sourceDir = modName ? config.mods?.[modName]?.personasDir : config.personasDir;
    const source = sourceDir ? path.join(sourceDir, `${roleName}.md`) : null;
    if (!source || !isFile(source)) throw new StoreError(`role file not found for ${member.role}`);
    const exportedName = modName ? `${modName}-${roleName}` : roleName;
    const rawPersona = fs.readFileSync(source, 'utf8');
    let personaText = rawPersona;

    let metadata = null;
    try { ({ metadata } = parseFrontMatter(rawPersona)); }
    catch { metadata = null; }
    if (Array.isArray(metadata?.skills) && metadata.skills.length) {
      const skillRenames = new Map();
      for (const rawSkill of metadata.skills) {
        if (typeof rawSkill !== 'string' || !rawSkill.trim()) continue;
        let resolved;
        try { resolved = loadConfiguredSkill(config, rawSkill.trim()); }
        catch (err) { throw new StoreError(`role ${member.role} skill '${rawSkill}': ${err.message}`); }
        const realSkillDir = fs.realpathSync(resolved.dir);
        let exportedSkillName = exportedSkillsByDir.get(realSkillDir);
        if (!exportedSkillName) {
          exportedSkillName = resolved.shortName;
          if (usedSkillNames.has(exportedSkillName)) {
            const base = resolved.mod ? `${resolved.mod}-${resolved.shortName}` : resolved.shortName;
            exportedSkillName = base;
            let n = 2;
            while (usedSkillNames.has(exportedSkillName)) exportedSkillName = `${base}-${n++}`;
          }
          const destSkillDir = path.join(targetDir, 'skills', exportedSkillName);
          copyDirSafe(resolved.dir, destSkillDir);
          if (exportedSkillName !== resolved.shortName) {
            const skillMdPath = path.join(destSkillDir, SKILL_FILE);
            fs.writeFileSync(
              skillMdPath,
              rewriteFrontMatterScalar(fs.readFileSync(skillMdPath, 'utf8'), 'name', exportedSkillName),
              'utf8',
            );
          }
          exportedSkillsByDir.set(realSkillDir, exportedSkillName);
          usedSkillNames.add(exportedSkillName);
        }
        if (rawSkill.trim() !== exportedSkillName) {
          skillRenames.set(rawSkill.trim(), exportedSkillName);
        }
      }
      if (skillRenames.size) {
        personaText = rewriteFrontMatterList(rawPersona, 'skills', skillRenames);
      }
    }

    fs.mkdirSync(path.join(targetDir, 'personas'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'personas', `${exportedName}.md`), personaText, 'utf8');
    exportedRoles.add(member.role);
    roleNames.set(member.role, exportedName);
  }

  const memberById = new Map(members.map((m) => [m.id, m]));
  const tasks = db.listTasks({ recurring: true, status: 'all', teamId: team.id, includeRetired: false });
  const exportedTasks = tasks.map((task) => {
    let promptFile = null;
    if (task.prompt_file) {
      const source = path.resolve(config.root, task.prompt_file);
      if (isFile(source)) {
        fs.mkdirSync(path.join(targetDir, 'tasks'), { recursive: true });
        promptFile = `tasks/${task.id}.md`;
        fs.copyFileSync(source, path.join(targetDir, promptFile));
      } else throw new StoreError(`task prompt file not found: ${task.prompt_file}`);
    }
    const fields = {};
    for (const field of TASK_FIELDS) if (task[field] !== null && task[field] !== undefined) fields[field] = task[field];
    return { title: task.title, member: memberById.get(task.member_id)?.name ?? null, ...fields,
      persona: task.persona ? (roleNames.get(task.persona) ?? task.persona) : null, prompt_file: promptFile };
  });

  const watches = db.listWatches({ teamId: team.id }).map((w) => ({
    name: w.name, command: w.command, every_minutes: w.every_minutes, metric: Boolean(w.metric), status: w.status,
  }));

  const teamJson = {
    name: team.name,
    goal: team.goal || '',
    rules: team.rules || '',
    brief_at: team.brief_at ?? null,
    members: members.map((m) => ({ name: m.name, lead: m.lead, role: m.role ? roleNames.get(m.role) : null, size: m.size, mode: m.mode })),
    tasks: exportedTasks,
    watches,
  };
  fs.writeFileSync(path.join(targetDir, 'team.json'), `${JSON.stringify(teamJson, null, 2)}\n`, 'utf8');

  const manifest = {
    name: slug,
    description: `Exported team ${team.name}`,
    ...(exportedRoles.size ? { personas: 'personas' } : {}),
    ...(usedSkillNames.size ? { skills: 'skills' } : {}),
  };
  fs.writeFileSync(path.join(targetDir, 'crewboss-mod.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  let memoryNotes = 0;
  let pendingMemory = null;
  if (withMemory) {
    const finishMemory = (groups) => {
      const notes = groups[0].map((n) => ({ owner: 'team', text: n.text, author: n.author, created_at: n.created_at }));
      for (let i = 0; i < members.length; i++) {
        notes.push(...groups[i + 1].map((n) => ({ owner: 'member', member: members[i].name, text: n.text, author: n.author, created_at: n.created_at })));
      }
      fs.writeFileSync(path.join(targetDir, 'memory.json'), `${JSON.stringify(notes, null, 2)}\n`, 'utf8');
      memoryNotes = notes.length;
    };
    const reads = [db.listMemory({ scopes: [`team:${team.id}`], limit: 100_000 }),
      ...members.map((member) => db.listMemory({ scopes: [`member:${member.id}`], limit: 100_000 }))];
    if (reads.some((read) => read?.then)) pendingMemory = Promise.all(reads).then(finishMemory);
    else finishMemory(reads);
  }

  const result = {
    dir: targetDir,
    team: team.name,
    members: members.length,
    skills: usedSkillNames.size,
    tasks: exportedTasks.length,
    watches: watches.length,
    memoryNotes,
  };
  return pendingMemory ? pendingMemory.then(() => ({ ...result, memoryNotes })) : result;
}

/** Create a team, its members, roles, skills, recurring tasks, watches, and optional memory from an exported folder. */
export function importTeam(config, db, dir, { rename = false, dryRun = false, now = new Date().toISOString() } = {}) {
  const sourceDir = path.resolve(config.root, dir);
  const teamJsonPath = path.join(sourceDir, 'team.json');
  if (!isFile(teamJsonPath)) throw new StoreError(`not an exported team folder (missing team.json): ${sourceDir}`);
  let teamJson;
  try { teamJson = JSON.parse(fs.readFileSync(teamJsonPath, 'utf8')); }
  catch (err) { throw new StoreError(`invalid team.json: ${err.message}`); }
  if (!teamJson || typeof teamJson.name !== 'string' || !teamJson.name.trim()) {
    throw new StoreError('invalid team.json: missing name');
  }
  if (!Array.isArray(teamJson.members) || teamJson.members.filter((m) => m?.lead).length !== 1) {
    throw new StoreError('invalid team.json: expected exactly one lead member');
  }
  for (const key of ['tasks', 'watches']) {
    if (teamJson[key] !== undefined && !Array.isArray(teamJson[key])) throw new StoreError(`invalid team.json: ${key} must be a list`);
  }

  let name = teamJson.name;
  if (db.getTeam(name)) {
    if (!rename) throw new StoreError(`team already exists: ${name}; pass --rename to import under a new name`);
    let n = 2;
    while (db.getTeam(`${teamJson.name} (${n})`)) n += 1;
    name = `${teamJson.name} (${n})`;
  }

  const memberNames = new Map();
  for (const member of teamJson.members) {
    if (!member || typeof member.name !== 'string' || member.name.length > 80 || !MEMBER_NAME_RE.test(member.name)
      || memberNames.has(member.name)) {
      throw new StoreError('invalid team.json: duplicate or missing member name');
    }
    let memberName = member.name;
    if (db.getMember(memberName)) {
      if (!rename) throw new StoreError(`member already exists: ${memberName}; pass --rename to import under a new name`);
      let n = 2;
      for (;;) {
        const base = member.name.slice(0, 79 - String(n).length).trimEnd();
        memberName = `${base} ${n}`;
        if (!db.getMember(memberName) && ![...memberNames.values()].includes(memberName)) break;
        n += 1;
      }
    }
    memberNames.set(member.name, memberName);
  }

  // Validate and plan skill imports first so renamed skills can be rewritten in imported personas.
  const sourceSkillsDir = path.join(sourceDir, 'skills');
  const skillNames = new Map();
  const skillCopies = [];
  if (isDir(sourceSkillsDir)) {
    for (const entry of fs.readdirSync(sourceSkillsDir).sort()) {
      if (!NAME_RE.test(entry)) continue;
      const sourceSkill = path.join(sourceSkillsDir, entry);
      if (!isDir(sourceSkill)) continue;
      try { loadSkill(entry, sourceSkillsDir); }
      catch (err) { throw new StoreError(`invalid exported skill '${entry}': ${err.message}`); }
      let targetName = entry;
      let targetSkill = path.join(config.skillsDir, targetName);
      if (fs.existsSync(targetSkill) && !dirsEqual(targetSkill, sourceSkill)) {
        if (!rename) throw new StoreError(`skill already exists with different content: ${entry}; pass --rename`);
        const base = `${slugify(name)}-${entry}`;
        targetName = base;
        let n = 2;
        while (fs.existsSync(path.join(config.skillsDir, targetName)) || [...skillNames.values()].includes(targetName)) {
          targetName = `${base}-${n++}`;
        }
        targetSkill = path.join(config.skillsDir, targetName);
      }
      skillNames.set(entry, targetName);
      if (!fs.existsSync(targetSkill)) {
        skillCopies.push({ source: sourceSkill, target: targetSkill, exportedName: entry, targetName });
      }
    }
  }
  const skillRenameMap = new Map([...skillNames.entries()].filter(([from, to]) => from !== to));

  const personaDir = path.join(sourceDir, 'personas');
  const roleNames = new Map();
  const roleCopies = [];
  if (isDir(personaDir)) {
    for (const file of fs.readdirSync(personaDir)) {
      if (!file.endsWith('.md') || !NAME_RE.test(file.slice(0, -3))) continue;
      const source = path.join(personaDir, file);
      const rawText = fs.readFileSync(source, 'utf8');
      const effectiveText = skillRenameMap.size ? rewriteFrontMatterList(rawText, 'skills', skillRenameMap) : rawText;
      let role = file.slice(0, -3);
      let target = path.join(config.personasDir, file);
      if (fs.existsSync(target) && !fs.readFileSync(target).equals(Buffer.from(effectiveText, 'utf8'))) {
        if (!rename) throw new StoreError(`role already exists with different content: ${role}; pass --rename`);
        const base = `${slugify(name)}-${role}`;
        role = base;
        let n = 2;
        while (fs.existsSync(path.join(config.personasDir, `${role}.md`))) role = `${base}-${n++}`;
        target = path.join(config.personasDir, `${role}.md`);
      }
      roleNames.set(file.slice(0, -3), role);
      if (!fs.existsSync(target)) roleCopies.push({ content: effectiveText, target });
    }
  }
  for (const member of teamJson.members) {
    if (member.role && !roleNames.has(member.role)) throw new StoreError(`role file not found for ${member.role}`);
  }
  if (dryRun) return { team: { name } };
  if (skillCopies.length) fs.mkdirSync(config.skillsDir, { recursive: true });
  for (const { source, target, exportedName, targetName } of skillCopies) {
    copyDirSafe(source, target);
    if (targetName !== exportedName) {
      const skillMdPath = path.join(target, SKILL_FILE);
      fs.writeFileSync(
        skillMdPath,
        rewriteFrontMatterScalar(fs.readFileSync(skillMdPath, 'utf8'), 'name', targetName),
        'utf8',
      );
    }
  }
  if (roleCopies.length) fs.mkdirSync(config.personasDir, { recursive: true });
  for (const { content, target } of roleCopies) fs.writeFileSync(target, content, 'utf8');

  const leadEntry = (teamJson.members ?? []).find((m) => m.lead) ?? null;
  const team = db.createTeam({
    name,
    goal: teamJson.goal ?? '',
    rules: teamJson.rules ?? '',
    brief_at: teamJson.brief_at ?? null,
    lead: memberNames.get(leadEntry.name),
    lead_role: leadEntry.role ? roleNames.get(leadEntry.role) : null,
    lead_size: leadEntry?.size ?? null,
    lead_mode: leadEntry?.mode ?? null,
  }, now);

  const memberByName = new Map([[leadEntry.name, team.lead]]);
  for (const m of teamJson.members ?? []) {
    if (m.lead) continue;
    const created = db.createMember({
      name: memberNames.get(m.name), team_id: team.id, role: m.role ? roleNames.get(m.role) : null,
      size: m.size ?? null, mode: m.mode ?? null,
    }, now);
    memberByName.set(m.name, created);
  }

  const createdTasks = [];
  for (const t of teamJson.tasks ?? []) {
    const member = t.member ? memberByName.get(t.member) : null;
    if (!member) throw new StoreError(`task member not found in export: ${t.member}`);
    let promptFile = null;
    if (t.prompt_file) {
      const source = path.resolve(sourceDir, t.prompt_file);
      if (!source.startsWith(`${sourceDir}${path.sep}`)) throw new StoreError(`task prompt escapes export folder: ${t.prompt_file}`);
      if (isFile(source)) {
        const relative = path.join('imports', `${team.id}-${createdTasks.length}.md`);
        const dest = path.resolve(config.root, relative);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(source, dest);
        promptFile = relative;
      } else throw new StoreError(`task prompt file not found: ${t.prompt_file}`);
    }
    createdTasks.push(db.createTask({
      title: t.title,
      name: t.name ?? null,
      goal: t.goal ?? '',
      member_id: member.id,
      status: t.status ?? 'open',
      recurrence: t.recurrence ?? 'adaptive',
      schedule: t.schedule ?? null,
      every_minutes: t.every_minutes ?? null,
      mode: t.mode ?? 'read',
      size: t.size ?? null,
      tool: t.tool ?? null,
      model: t.model ?? null,
      effort: t.effort ?? null,
      persona: t.persona ? (roleNames.get(t.persona) ?? t.persona) : null,
      allowed_tools: t.allowed_tools ?? [],
      disallowed_tools: t.disallowed_tools ?? [],
      approval: t.approval ?? [],
      collect: t.collect ?? null,
      collect_timeout_minutes: t.collect_timeout_minutes ?? null,
      prompt_file: promptFile,
      project: t.project ?? null,
      timeout_minutes: t.timeout_minutes ?? null,
      deep_size: t.deep_size ?? null,
      deep_allow_paid: t.deep_allow_paid ?? false,
      deep_max_per_hour: t.deep_max_per_hour ?? 4,
      next_check_at: now,
      source: 'store',
    }, { now }));
  }

  const createdWatches = (teamJson.watches ?? []).map((w) => {
    const watch = db.createWatch({
      team_id: team.id, name: w.name, command: w.command, every_minutes: w.every_minutes ?? 15, metric: Boolean(w.metric),
    }, now);
    return w.status === 'paused' ? db.updateWatch(watch.id, { status: 'paused' }, now) : watch;
  });

  let memoryNotes = 0;
  const pendingMemory = [];
  const memoryPath = path.join(sourceDir, 'memory.json');
  if (isFile(memoryPath)) {
    let notes = [];
    try { notes = JSON.parse(fs.readFileSync(memoryPath, 'utf8')); } catch { notes = []; }
    if (Array.isArray(notes)) {
      for (const n of notes) {
        if (!n || typeof n.text !== 'string') continue;
        if (n.owner === 'team') {
          pendingMemory.push(db.addMemory({ scope: `team:${team.id}`, text: n.text, author: n.author ?? '' }));
          memoryNotes += 1;
        } else if (n.owner === 'member' && memberByName.has(n.member)) {
          pendingMemory.push(db.addMemory({ scope: `member:${memberByName.get(n.member).id}`, text: n.text, author: n.author ?? '' }));
          memoryNotes += 1;
        }
      }
    }
  }

  const result = {
    team: db.getTeam(team.id),
    members: memberByName.size,
    skills: skillNames.size,
    tasks: createdTasks.length,
    watches: createdWatches.length,
    memoryNotes,
  };
  return pendingMemory.some((pending) => pending?.then) ? Promise.all(pendingMemory).then(() => result) : result;
}
