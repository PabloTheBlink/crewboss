/** Queue a pause notice through the existing outbound team/task channel delivery. */
export function deliverPauseNotice(store, config, kind, item, { reason = null, actor = null, at = new Date().toISOString() } = {}) {
  const coordinator = config?.policy?.coordinatorTeam
    ? store.getTeam(config.policy.coordinatorTeam) : null;
  const ownerKind = coordinator || kind === 'team' || item.team_id ? 'team' : 'task';
  const ownerId = coordinator?.id ?? (kind === 'team' ? item.id : item.team_id ?? item.id);
  const name = kind === 'team' ? item.name : item.title;
  const by = actor?.name ? `; requested by ${actor.name}${actor.auth ? ` (${actor.auth})` : ''}` : '';
  const why = reason?.trim() ? `; reason: ${reason.trim()}` : '';
  return store.deliver(ownerKind, ownerId, {
    direction: 'out', kind: 'message', origin: 'system', at,
    text: `${kind === 'team' ? 'Team' : 'Task'} paused: ${name} (${item.id})${why}${by}`,
  });
}
