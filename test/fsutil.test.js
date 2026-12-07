import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { findBinary } from '../src/fsutil.js';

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
