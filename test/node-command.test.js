import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hasVersionedPath, stableNodeCommand } from '../src/node-command.js';

/** A fake fs: `files` maps a path to its real path; only those exist (and are executable). */
function fakeFs(files) {
  return {
    realpathSync(file) {
      if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[file];
    },
    accessSync(file) {
      if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
}

const MISE = '/home/u/.local/share/mise/installs/node/26.10.0/bin/node';
const ENV_NODE = ['/usr/bin/env', 'node'];

test('paths with a version segment are recognised', () => {
  assert.ok(hasVersionedPath(MISE));
  assert.ok(hasVersionedPath('/home/u/.nvm/versions/node/v22.1.0/bin/node'));
  assert.ok(hasVersionedPath('/opt/homebrew/Cellar/node/22.1.0/bin/node'));
  assert.ok(hasVersionedPath('/opt/homebrew/opt/node@22/bin/node'));
  assert.ok(!hasVersionedPath('/opt/homebrew/bin/node'));
  assert.ok(!hasVersionedPath('/home/u/.local/share/mise/shims/node'));
});

test('a versioned node on the PATH (mise, nvm) is not used', () => {
  const fsApi = fakeFs({ [MISE]: MISE });
  const env = { PATH: '/home/u/.local/share/mise/installs/node/26.10.0/bin:/usr/bin' };
  assert.deepEqual(stableNodeCommand({ env, execPath: MISE, fsApi }), ENV_NODE);
});

test('a stable symlink to the running node is used', () => {
  const cellar = '/opt/homebrew/Cellar/node/22.1.0/bin/node';
  const fsApi = fakeFs({ '/opt/homebrew/bin/node': cellar, [cellar]: cellar });
  const env = { PATH: '/usr/local/sbin:/opt/homebrew/bin:/usr/bin' };
  assert.deepEqual(stableNodeCommand({ env, execPath: cellar, fsApi }), ['/opt/homebrew/bin/node']);
});

test('a stable node that is a different file than the running one is not used', () => {
  const fsApi = fakeFs({ '/usr/bin/node': '/usr/bin/node', [MISE]: MISE });
  assert.deepEqual(stableNodeCommand({ env: { PATH: '/usr/bin' }, execPath: MISE, fsApi }), ENV_NODE);
});

test('a shim is used even though it cannot be compared', () => {
  const shim = '/home/u/.local/share/mise/shims/node';
  const fsApi = fakeFs({ [shim]: '/usr/bin/mise', [MISE]: MISE });
  const env = { PATH: '/home/u/.local/share/mise/shims:/usr/bin' };
  assert.deepEqual(stableNodeCommand({ env, execPath: MISE, fsApi }), [shim]);
});

test('without node on the PATH (or an empty or relative PATH) it falls back to /usr/bin/env node', () => {
  const fsApi = fakeFs({ [MISE]: MISE });
  assert.deepEqual(stableNodeCommand({ env: { PATH: '/usr/bin:/bin' }, execPath: MISE, fsApi }), ENV_NODE);
  assert.deepEqual(stableNodeCommand({ env: { PATH: '' }, execPath: MISE, fsApi }), ENV_NODE);
  assert.deepEqual(stableNodeCommand({ env: {}, execPath: MISE, fsApi }), ENV_NODE);
  assert.deepEqual(stableNodeCommand({ env: { PATH: 'bin:.' }, execPath: MISE, fsApi }), ENV_NODE);
});
