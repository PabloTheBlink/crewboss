/** Build the tracker described by a validated `tracker` config entry. */
import { ConfigError } from '../errors.js';
import { CommandTracker } from './command.js';
import { makeFileTracker } from './file.js';

export function makeTracker(tracker, root, deps = {}) {
  if (tracker.type === 'file') return makeFileTracker({ dir: tracker.dir }, root);
  if (tracker.type === 'command') return new CommandTracker(tracker, root, deps);
  throw new ConfigError(`unknown tracker type '${tracker.type}'`);
}
