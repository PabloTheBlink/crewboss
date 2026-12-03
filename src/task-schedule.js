/** Scheduled entries managed alongside routines, without launching an agent. */
export function scheduledEntries(config) {
  const entries = config.routines.filter((routine) => routine.enabled);
  return [...entries, ...(config.tasks?.stale_after_days === undefined ? []
    : [{ name: 'tidy', schedule: '*-*-* 07:00:00', tidy: true }]),
  { name: 'tick', schedule: '*-*-* *:00/5:00', tick: true }];
}

/** Activated mod services share the installer, but have no schedule. */
export function serviceEntries(config) {
  return (config.services ?? []).map((service) => ({ ...service, name: `service-${service.name}`, service: true }));
}
