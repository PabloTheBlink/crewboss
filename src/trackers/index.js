/** Build the tracker described by a validated `tracker` config entry. */
import { ConfigError } from '../errors.js';
import { CommandTracker } from './command.js';
import { makeFileTracker } from './file.js';
import { LocalTracker } from './local.js';

/** `store` is required for the `local` tracker; `spawn`/`kill` are for tests of `command`. */
export function makeTracker(tracker, root, { store = null, spawn, kill } = {}) {
  if (tracker.type === 'local') {
    if (!store) throw new ConfigError('the local tracker needs the local store');
    return new LocalTracker(store);
  }
  if (tracker.type === 'file') return makeFileTracker({ dir: tracker.dir }, root);
  if (tracker.type === 'command') return new CommandTracker(tracker, root, { spawn, kill });
  throw new ConfigError(`unknown tracker type '${tracker.type}'`);
}
