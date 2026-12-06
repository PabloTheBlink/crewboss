/** Invalid or missing configuration. */
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** A sync extension failed to push or pull tasks or reports. */
export class SyncError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SyncError';
  }
}

/** A sync extension does not implement an optional operation (answered {"error": "unsupported"}). */
export class UnsupportedError extends SyncError {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedError';
  }
}

/** The local store (SQLite) could not be opened, migrated or written. */
export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

/** An executable plugin failed: non-zero exit, timeout or invalid JSON. */
export class PluginError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PluginError';
  }
}

/** A child process exceeded its time limit and its process group was killed. */
export class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}
