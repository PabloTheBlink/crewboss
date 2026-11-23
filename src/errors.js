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

/** A child process exceeded its time limit and its process group was killed. */
export class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}
