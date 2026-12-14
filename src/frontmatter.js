/** Shared YAML-like front matter parser and targeted rewriters for persona and skill Markdown files. */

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

/** Rewrite a single scalar front matter key (e.g. `name`) while preserving the rest of the file. */
export function rewriteFrontMatterScalar(text, key, newValue) {
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') throw new Error('missing front matter');
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) throw new Error('unclosed front matter');
  for (let i = 1; i < end; i += 1) {
    const stripped = lines[i].trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const colon = stripped.indexOf(':');
    if (colon === -1) continue;
    if (stripped.slice(0, colon).trim() === key) {
      const indent = lines[i].slice(0, lines[i].indexOf(stripped));
      lines[i] = `${indent}${key}: ${newValue}`;
      break;
    }
  }
  return lines.join('\n');
}

/** Rewrite entries of a front matter list key (inline or block) using `renameMap`. */
export function rewriteFrontMatterList(text, key, renameMap) {
  if (!renameMap || renameMap.size === 0) return text;
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== '---') throw new Error('missing front matter');
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
  if (end === -1) throw new Error('unclosed front matter');

  let inTargetList = false;
  for (let i = 1; i < end; i += 1) {
    const stripped = lines[i].trim();
    if (!stripped || stripped.startsWith('#')) continue;
    if (stripped.startsWith('- ') && inTargetList) {
      const rawItem = stripped.slice(2).trim();
      const unquoted = unquote(rawItem);
      if (renameMap.has(unquoted)) {
        const prefix = lines[i].slice(0, lines[i].indexOf('- ') + 2);
        lines[i] = `${prefix}${renameMap.get(unquoted)}`;
      }
      continue;
    }
    inTargetList = false;
    const colon = stripped.indexOf(':');
    if (colon === -1) continue;
    const lineKey = stripped.slice(0, colon).trim();
    if (lineKey !== key) continue;
    const val = stripped.slice(colon + 1).trim();
    if (!val) {
      inTargetList = true;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      const items = inner ? inner.split(',').map((item) => unquote(item.trim())) : [];
      const mapped = items.map((item) => renameMap.get(item) ?? item);
      const indent = lines[i].slice(0, lines[i].indexOf(stripped));
      lines[i] = `${indent}${key}: [${mapped.join(', ')}]`;
    }
  }
  return lines.join('\n');
}
