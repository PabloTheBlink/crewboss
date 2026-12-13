import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  clearFindBinaryCache,
  FIND_BINARY_HEADER_BYTES,
  FIND_BINARY_TTL_MS,
  findBinary,
  findBinaryAsync,
} from '../src/fsutil.js';

test('findBinary resolves mise shims to the installed executable', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const install = path.join(root, 'installs', 'codex', '1.2.3', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(install, { recursive: true });
  const installed = path.join(install, 'codex');
  fs.writeFileSync(installed, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nmise use -g codex\nexec mise x codex -- codex "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'mise'), `#!/bin/sh\nprintf '%s\\n' '${installed}'\n`, { mode: 0o755 });

  assert.equal(findBinary('codex', { PATH: bin }), installed);
});

test('findBinary returns a regular PATH executable unchanged', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, 'agy');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  assert.equal(findBinary('agy', { PATH: root }), binary);
});

test('findBinary resolves a 50 MB sparse binary reading at most 4 KB', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-large-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const elfBinary = path.join(root, 'huge-cli');
  const fd = fs.openSync(elfBinary, 'w', 0o755);
  fs.writeSync(fd, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  fs.ftruncateSync(fd, 50 * 1024 * 1024);
  fs.closeSync(fd);
  assert.equal(fs.statSync(elfBinary).size, 50 * 1024 * 1024);

  let totalBytesRead = 0;
  let readCalls = 0;
  let execCalls = 0;
  const countedFs = {
    constants: fs.constants,
    accessSync: (...args) => fs.accessSync(...args),
    statSync: (...args) => fs.statSync(...args),
    realpathSync: (...args) => fs.realpathSync(...args),
    openSync: (...args) => fs.openSync(...args),
    closeSync: (...args) => fs.closeSync(...args),
    readSync(fileFd, buffer, offset, length, position) {
      readCalls += 1;
      const n = fs.readSync(fileFd, buffer, offset, length, position);
      totalBytesRead += n;
      return n;
    },
    readFileSync() {
      throw new Error('findBinary must not call readFileSync');
    },
  };

  const resolved = findBinary('huge-cli', { PATH: root }, {
    fs: countedFs,
    execFile() {
      execCalls += 1;
      throw new Error('should not invoke mise for a non-shebang binary');
    },
    cache: new Map(),
  });

  assert.equal(resolved, elfBinary);
  assert.equal(readCalls, 1);
  assert.ok(totalBytesRead > 0 && totalBytesRead <= FIND_BINARY_HEADER_BYTES);
  assert.equal(execCalls, 0);
});

test('findBinary resolves a #! mise exec shim via injected mise which and skips non-shebang files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-mise-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bin = path.join(root, 'bin');
  const install = path.join(root, 'installs', 'claude');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(install, { recursive: true });

  const realClaude = path.join(install, 'claude');
  fs.writeFileSync(realClaude, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexec mise exec claude -- claude "$@"\n', { mode: 0o755 });

  // Non-shebang binary whose bytes happen to contain "mise exec" must skip the mise check.
  const nativeWithText = path.join(bin, 'native-tool');
  fs.writeFileSync(nativeWithText, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('mise exec native-tool')]), { mode: 0o755 });

  const calls = [];
  const execFile = (cmd, args) => {
    calls.push([cmd, args]);
    return `${realClaude}\n`;
  };

  const cache = new Map();
  assert.equal(findBinary('claude', { PATH: bin }, { execFile, cache }), fs.realpathSync(realClaude));
  assert.deepEqual(calls, [['mise', ['which', 'claude']]]);

  assert.equal(findBinary('native-tool', { PATH: bin }, { execFile, cache }), nativeWithText);
  assert.equal(calls.length, 1, 'mise which is not called when binary does not start with #!');
});

test('findBinary memoizes per (name, PATH) and refreshes after the TTL expires', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-ttl-'));
  t.after(() => {
    clearFindBinaryCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dirA = path.join(root, 'a');
  const dirB = path.join(root, 'b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  let nowMs = 1_000_000;
  const now = () => nowMs;

  // Initially missing in dirA -> cached as null.
  assert.equal(findBinary('newtool', { PATH: dirA }, { now }), null);

  // Install binary in dirA; within TTL, cached null is returned.
  const binA = path.join(dirA, 'newtool');
  fs.writeFileSync(binA, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  nowMs += FIND_BINARY_TTL_MS - 1;
  assert.equal(findBinary('newtool', { PATH: dirA }, { now }), null);

  // Different PATH is keyed independently and sees a binary installed in dirB immediately.
  const binB = path.join(dirB, 'newtool');
  fs.writeFileSync(binB, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(findBinary('newtool', { PATH: dirB }, { now }), binB);

  // Once TTL elapses for dirA, the newly installed binary is discovered.
  nowMs += 1;
  assert.equal(findBinary('newtool', { PATH: dirA }, { now }), binA);

  // Removing the binary within the new TTL window still serves the memoized path until expiry.
  fs.rmSync(binA);
  nowMs += FIND_BINARY_TTL_MS - 1;
  assert.equal(findBinary('newtool', { PATH: dirA }, { now }), binA);

  nowMs += 1;
  assert.equal(findBinary('newtool', { PATH: dirA }, { now }), null);
});

test('findBinaryAsync resolves asynchronously without reading whole binaries and shares memo cache', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crewboss-fsutil-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bin = path.join(root, 'bin');
  const install = path.join(root, 'installs', 'codex');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(install, { recursive: true });

  const realCodex = path.join(install, 'codex');
  fs.writeFileSync(realCodex, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexec mise exec codex -- codex "$@"\n', { mode: 0o755 });

  let execCalls = 0;
  let nowMs = 5_000;
  const cache = new Map();
  const execFile = async (cmd, args) => {
    execCalls += 1;
    assert.deepEqual([cmd, args], ['mise', ['which', 'codex']]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return `${realCodex}\n`;
  };

  const resolved = await findBinaryAsync('codex', { PATH: bin }, { execFile, now: () => nowMs, cache });
  assert.equal(resolved, fs.realpathSync(realCodex));
  assert.equal(execCalls, 1);

  // Sync findBinary hits the shared cache populated by findBinaryAsync.
  assert.equal(findBinary('codex', { PATH: bin }, {
    execFile() { throw new Error('expected cache hit'); },
    now: () => nowMs + 1000,
    cache,
  }), fs.realpathSync(realCodex));
});
