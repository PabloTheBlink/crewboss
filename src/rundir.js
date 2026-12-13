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

/** Largest answer.md / prompt.txt returned over the API; longer files are cut and flagged. */
export const MAX_ANSWER_BYTES = 200_000;
export const MAX_LOG_TAIL_BYTES = 20_000;
export const MAX_RUN_LOG_TAIL_BYTES = 65_536;
export const TASK_SUMMARY_CHARS = 300;

/** Read a UTF-8 file, at most `max` bytes (the first ones, or the last with `tail`); null if missing. */
export function readCapped(file, max, { tail = false } = {}) {
  // No symlinks (O_NOFOLLOW), no blocking on a FIFO (O_NONBLOCK), and only regular files.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const { size } = stat;
    const length = Math.min(size, max);
    const offset = tail ? size - length : 0;
    const buffer = Buffer.alloc(length);
    if (length > 0) fs.readSync(fd, buffer, 0, length, offset);
    return { text: buffer.toString('utf8'), truncated: size > max, size, offset, next_offset: offset + length };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read up to `max` bytes from `file` starting at byte `since`; null if missing or unsafe. */
export function readFromOffset(file, since, max = MAX_RUN_LOG_TAIL_BYTES) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const { size } = stat;
    const offset = Math.min(Math.max(0, since), size);
    const available = size - offset;
    const length = Math.min(available, max);
    const buffer = Buffer.alloc(length);
    if (length > 0) fs.readSync(fd, buffer, 0, length, offset);
    return { text: buffer.toString('utf8'), truncated: available > max, size, offset, next_offset: offset + length };
  } finally {
    fs.closeSync(fd);
  }
}

/** Safely return byte size of a regular non-symlink file, or null if missing/unsafe. */
export function safeFileSize(file) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(file, flags);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    return stat.isFile() ? stat.size : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The task of an agent run: what follows the last `# Task` heading of its prompt.txt. */
export function taskFromPrompt(prompt) {
  const marker = prompt.lastIndexOf('\n# Task\n');
  const rest = marker >= 0 ? prompt.slice(marker + 8) : '';
  return rest.split('\n# Attachment\n')[0].trim();
}

/** A run's log file, only if its real log_dir lives inside the configured real logsDir. */
export function runFile(run, logsDir, name) {
  if (!run.log_dir || !logsDir) return null;
  let dir;
  let logs;
  try {
    dir = fs.realpathSync(run.log_dir);
    logs = fs.realpathSync(logsDir);
  } catch {
    return null;
  }
  if (!dir.startsWith(`${logs}${path.sep}`)) return null;
  return path.join(dir, name);
}

/** Safely read prompt.txt, answer.md, and agent.log (tail or from `since` byte offset) for a run inside logsDir. */
export function readRunFiles(run, logsDir, {
  maxPromptBytes = MAX_ANSWER_BYTES,
  maxAnswerBytes = MAX_ANSWER_BYTES,
  maxLogBytes = MAX_RUN_LOG_TAIL_BYTES,
  since = null,
} = {}) {
  const safeRead = (fileName, max, options) => {
    const file = runFile(run, logsDir, fileName);
    if (!file) return null;
    const content = readCapped(file, max, options);
    return content ? { path: file, ...content } : null;
  };
  const logFile = runFile(run, logsDir, 'agent.log');
  let log = null;
  if (logFile) {
    const content = since !== null && since !== undefined
      ? readFromOffset(logFile, since, maxLogBytes)
      : readCapped(logFile, maxLogBytes, { tail: true });
    if (content) log = { path: logFile, ...content };
  }
  return {
    prompt: safeRead('prompt.txt', maxPromptBytes),
    answer: safeRead('answer.md', maxAnswerBytes),
    log,
  };
}

/** A run enriched with its repo basename and task preview (from prompt.txt inside logsDir). */
export function runView(run, logsDir, { fullTask = false, taskCache = null } = {}) {
  let task = '';
  if (run.kind === 'agent') {
    if (taskCache?.has(run.id)) {
      task = taskCache.get(run.id);
    } else {
      const file = runFile(run, logsDir, 'prompt.txt');
      const prompt = file ? readCapped(file, MAX_ANSWER_BYTES) : null;
      task = prompt ? taskFromPrompt(prompt.text) : '';
      if (prompt && taskCache) taskCache.set(run.id, task);
    }
  }
  return {
    ...run,
    repo: run.work_dir ? path.basename(run.work_dir) : null,
    task: fullTask || task.length <= TASK_SUMMARY_CHARS ? task : `${task.slice(0, TASK_SUMMARY_CHARS)}…`,
  };
}
