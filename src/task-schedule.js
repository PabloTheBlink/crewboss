/** Scheduled entries managed alongside routines, without launching an agent. */
export function scheduledEntries(config) {
  const entries = config.routines.filter((routine) => routine.enabled);
  return config.tasks?.stale_after_days === undefined ? entries
    : [...entries, { name: 'tidy', schedule: '*-*-* 07:00:00', tidy: true }];
}
