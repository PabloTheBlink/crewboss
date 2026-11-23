/** Build the tracker described by a validated `tracker` config entry. */
import { ConfigError } from '../errors.js';
import { makeFileTracker } from './file.js';

export function makeTracker(tracker, root) {
  if (tracker.type === 'file') return makeFileTracker({ dir: tracker.dir }, root);
  throw new ConfigError(`tracker type '${tracker.type}' is not supported yet`);
}
