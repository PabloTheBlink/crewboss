/** Pick the scheduler of this system for `routines install|uninstall`: systemd on Linux, launchd on macOS. */
import { manageLaunchd } from './launchd.js';
import { manageUnits } from './units.js';

export function schedulerFor(platform) {
  if (platform === 'linux') return 'systemd';
  if (platform === 'darwin') return 'launchd';
  throw new Error(`routines install is not supported on ${platform}; run routines with "crewboss routines run <name>" from your own scheduler`);
}

/**
 * Install (or with uninstall remove) the schedules of the enabled routines.
 * options: {uninstall, platform, unitDir, systemctl} for systemd, {agentsDir, launchctl, uid} for launchd.
 */
export function manageSchedules(config, { platform = process.platform, unitDir, systemctl, agentsDir, launchctl, uid, uninstall = false } = {}) {
  const scheduler = schedulerFor(platform);
  const result = scheduler === 'launchd'
    ? manageLaunchd(config, { uninstall, agentsDir, launchctl, uid })
    : manageUnits(config, { uninstall, unitDir, systemctl });
  return { scheduler, ...result };
}
