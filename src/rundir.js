import fs from 'node:fs';
import path from 'node:path';

const pad = (n) => String(n).padStart(2, '0');

/** Local time as YYYYmmdd-HHMM. */
export function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** Local time as YYYY-mm-dd HH:MM, for report titles. */
export function humanStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local time as ISO 8601 with offset, e.g. 2026-11-23T10:00:00+01:00. */
export function isoNow(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Return base/name+suffix, or base/name-N+suffix if it already exists. */
export function uniquePath(base, name, suffix = '') {
  let candidate = path.join(base, `${name}${suffix}`);
  for (let n = 1; fs.existsSync(candidate); n += 1) {
    candidate = path.join(base, `${name}-${n}${suffix}`);
  }
  return candidate;
}

/** Create base/<YYYYmmdd-HHMM>[-n]/ and return its path. */
export function newRunDir(base, date = new Date()) {
  fs.mkdirSync(base, { recursive: true });
  const dir = uniquePath(base, stamp(date));
  fs.mkdirSync(dir);
  return dir;
}
