/** Shared fixtures for the test suite. Never spawns real CLIs. */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

export const TIERS = {
  small: [{ tool: 'claude', model: 'haiku' }],
  medium: [{ tool: 'claude', model: 'sonnet' }, { tool: 'claude', model: 'opus', effort: 'high' }],
  large: [{ tool: 'claude', model: 'opus', paid: true }],
};

export const DEV_PERSONA = [
  '---',
  'name: dev',
  'size: medium',
  'skills:',
  '  - agents/skills/dummy.md',
  'dir: .',
  '---',
  'Executing dev soul.',
  '',
].join('\n');

export function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreman-test-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A workspace root with foreman.json, a persona "dev" and its skill. */
export function makeWorkspace(config = {}) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'agents/skills'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents/skills/dummy.md'), '# Dummy Skill\nInstructions here.', 'utf8');
  fs.writeFileSync(path.join(root, 'agents/dev.md'), DEV_PERSONA, 'utf8');
  const configPath = path.join(root, 'foreman.json');
  fs.writeFileSync(configPath, JSON.stringify({ tiers: TIERS, ...config }), 'utf8');
  return { root, configPath };
}

/** Collects writes like a stream. */
export function sink() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)), text: () => chunks.join('') };
}

/**
 * Fake child_process.spawn: records calls, writes `stdout`/`stderr` to the fds
 * given in stdio and closes with `code`. With `hang`, it never closes on its own.
 */
export function fakeSpawn({ stdout = '', stderr = '', code = 0, hang = false } = {}) {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 4242;
    children.push(child);
    if (!hang) {
      setImmediate(() => {
        const [, out, err] = opts.stdio;
        if (stdout) fs.writeSync(out, stdout);
        if (stderr) fs.writeSync(err, stderr);
        child.emit('close', code, null);
      });
    }
    return child;
  };
  spawn.calls = calls;
  spawn.children = children;
  return spawn;
}

/** Fake runners.launch for agent tests. */
export function fakeLaunch({ returncode = 0, answer = 'Done.', error = null } = {}) {
  const calls = [];
  const launch = async (candidate, prompt, runDir, workDir, opts) => {
    calls.push({ candidate, prompt, runDir, workDir, opts });
    if (error) throw error;
    fs.writeFileSync(path.join(runDir, 'answer.md'), answer, 'utf8');
    fs.writeFileSync(path.join(runDir, 'agent.log'), answer, 'utf8');
    return { returncode, duration: 1 };
  };
  launch.calls = calls;
  return launch;
}

export function onlyRunDir(base) {
  const entries = fs.readdirSync(base);
  if (entries.length !== 1) throw new Error(`expected one run dir in ${base}, got ${entries}`);
  return path.join(base, entries[0]);
}
