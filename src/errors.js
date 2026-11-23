/** Invalid or missing configuration. */
export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** A task tracker failed to read or write tasks or reports. */
export class TrackerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TrackerError';
  }
}

/** The tracker does not implement an operation (a plugin answered {"error": "unsupported"}). */
export class UnsupportedError extends TrackerError {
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
