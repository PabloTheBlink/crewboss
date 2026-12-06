/** Systemd/launchd entries managed by `crewboss install` / `uninstall`: only tick, optional tidy, and mod services. */
export function scheduledEntries(config) {
  return [
    ...(config.tidy?.stale_after_days === undefined ? []
      : [{ name: 'tidy', schedule: '*-*-* 07:00:00', tidy: true }]),
    { name: 'tick', schedule: '*-*-* *:00/5:00', tick: true },
  ];
}

/** Activated mod services share the installer, with no timer. */
export function serviceEntries(config) {
  return (config.services ?? []).map((service) => ({ ...service, name: `service-${service.name}`, service: true }));
}
