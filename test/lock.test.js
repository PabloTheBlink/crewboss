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
