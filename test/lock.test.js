import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { acquireLock, processAlive } from '../src/lock.js';
import { tmpDir } from './helpers.js';

const lockFile = () => path.join(tmpDir(), 'routines', 'audit.lock');

test('acquireLock creates the lock with the PID and release removes it', () => {
  const file = lockFile();
  const release = acquireLock(file, { pid: 1234 });
  assert.equal(typeof release, 'function');
  assert.equal(fs.readFileSync(file, 'utf8'), '1234\n');
  release();
  assert.ok(!fs.existsSync(file));
});

test('a lock held by a live process is not taken', () => {
  const file = lockFile();
  acquireLock(file, { pid: 1111 });
  assert.equal(acquireLock(file, { pid: 2222, isAlive: () => true }), null);
  assert.equal(fs.readFileSync(file, 'utf8'), '1111\n');
});

test('a stale lock whose process is gone is cleaned and retaken', () => {
  const file = lockFile();
  acquireLock(file, { pid: 1111 });
  const checked = [];
  const release = acquireLock(file, { pid: 2222, isAlive: (pid) => { checked.push(pid); return false; } });
  assert.deepEqual(checked, [1111]);
  assert.equal(typeof release, 'function');
  assert.equal(fs.readFileSync(file, 'utf8'), '2222\n');
});

test('an empty lock file counts as held; garbage counts as stale', () => {
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  assert.equal(acquireLock(file, { pid: 2222, isAlive: () => false }), null);
  fs.writeFileSync(file, 'not-a-pid');
  assert.equal(typeof acquireLock(file, { pid: 2222, isAlive: () => true }), 'function');
});

test('release does not remove a lock taken over by another process', () => {
  const file = lockFile();
  const release = acquireLock(file, { pid: 1111 });
  fs.writeFileSync(file, '3333\n');
  release();
  assert.equal(fs.readFileSync(file, 'utf8'), '3333\n');
});

test('processAlive detects the current process', () => {
  assert.equal(processAlive(process.pid), true);
});

test('processAlive rejects non-positive and non-integer PIDs', () => {
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(-1), false);
  assert.equal(processAlive(NaN), false);
});

test('processAlive treats EPERM and ESRCH as dead (e.g. PID 1/2 from a PID namespace)', () => {
  const errWith = (code) => Object.assign(new Error(code), { code });
  assert.equal(processAlive(2, { kill: () => { throw errWith('EPERM'); } }), false);
  assert.equal(processAlive(99999, { kill: () => { throw errWith('ESRCH'); } }), false);
});

test('processAlive on Linux accepts live crewboss processes and rejects unrelated, kernel, or zombie processes', () => {
  const fakeProc = (files) => (file) => {
    if (file in files) return files[file];
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  };
  const base = { kill: () => {}, platform: 'linux', selfPid: 5000 };

  assert.equal(processAlive(42, {
    ...base,
    readFile: fakeProc({
      '/proc/42/stat': '42 (node) S 1 42 42 0 -1',
      '/proc/42/cmdline': '/usr/bin/node\0/usr/local/bin/crewboss\0agent\0gala\0',
    }),
  }), true);

  assert.equal(processAlive(43, {
    ...base,
    readFile: fakeProc({
      '/proc/43/stat': '43 (node) S 1 43 43 0 -1',
      '/proc/43/cmdline': '/usr/bin/node\0/srv/crewboss/bin/crewboss.js\0serve\0',
    }),
  }), true);

  // Same-user unrelated process (e.g. systemd --user or python3 with recycled/namespace PID)
  assert.equal(processAlive(915, {
    ...base,
    readFile: fakeProc({
      '/proc/915/stat': '915 (systemd) S 1 915 915 0 -1',
      '/proc/915/cmdline': '/usr/lib/systemd/systemd\0--user\0',
    }),
  }), false);

  // Unrelated node process must not be mistaken for crewboss
  assert.equal(processAlive(916, {
    ...base,
    readFile: fakeProc({
      '/proc/916/stat': '916 (node) S 1 916 916 0 -1',
      '/proc/916/cmdline': '/usr/bin/node\0/home/user/crewboss-office-3d/server.js\0',
    }),
  }), false);

  // Kernel thread (empty cmdline)
  assert.equal(processAlive(2, {
    ...base,
    readFile: fakeProc({
      '/proc/2/stat': '2 (kthreadd) S 0 0 0 0 -1',
      '/proc/2/cmdline': '',
    }),
  }), false);

  // Zombie crewboss process (even with parentheses in comm)
  assert.equal(processAlive(44, {
    ...base,
    readFile: fakeProc({
      '/proc/44/stat': '44 (node (v22)) Z 1 44 44 0 -1',
      '/proc/44/cmdline': '/usr/bin/node\0/usr/local/bin/crewboss\0',
    }),
  }), false);

  // Vanished between kill() and /proc read while /proc is mounted
  assert.equal(processAlive(45, {
    ...base,
    readFile: fakeProc({ '/proc/5000/stat': '5000 (node) R 1 5000 5000 0 -1' }),
  }), false);

  // Graceful fallback when /proc is not mounted at all
  assert.equal(processAlive(46, {
    ...base,
    readFile: fakeProc({}),
  }), true);
});

test('processAlive on non-Linux relies on kill(pid, 0) without reading /proc', () => {
  let readCalled = false;
  assert.equal(processAlive(42, {
    kill: () => {},
    platform: 'darwin',
    selfPid: 5000,
    readFile: () => { readCalled = true; return ''; },
  }), true);
  assert.equal(readCalled, false);
});
