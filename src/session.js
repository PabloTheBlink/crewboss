/**
 * Identity of a Claude Code session. Every session has CLAUDE_CODE_MESSAGING_SOCKET in its
 * environment (inherited by its hooks and Bash commands), and `uds:<that path>` is the address
 * `SendMessage` accepts to write to it. crewboss uses that address as the main session's name in
 * `presence` and the default `agent --notify`, so nothing needs to be configured.
 */
import { NOTIFY_ENV, RUN_ID_ENV } from './events.js';

export const MESSAGING_SOCKET_ENV = 'CLAUDE_CODE_MESSAGING_SOCKET';
export const MESSAGING_TOKEN_ENV = 'CLAUDE_CODE_MESSAGING_TOKEN';
export const UDS_PREFIX = 'uds:';
export const DUTY_PREFIX = 'duty:';
export const TEAM_PREFIX = 'team:';
export const MEMBER_PREFIX = 'member:';

/** The mailbox owner in a `duty:<id>`, `team:<id>`, or `member:<id>` notify address, or null for any other address. */
export function ownerFromAddress(address) {
  if (typeof address !== 'string') return null;
  for (const [prefix, kind] of [[DUTY_PREFIX, 'duty'], [TEAM_PREFIX, 'team'], [MEMBER_PREFIX, 'member']]) {
    if (address.startsWith(prefix)) {
      const id = address.slice(prefix.length).trim();
      return id ? { kind, id } : null;
    }
  }
  return null;
}

/** The address `SendMessage` accepts for the session that owns `env` (`uds:<socket path>`), or null. */
export function sessionFromEnv(env = process.env) {
  const socket = typeof env?.[MESSAGING_SOCKET_ENV] === 'string' ? env[MESSAGING_SOCKET_ENV].trim() : '';
  return socket ? `${UDS_PREFIX}${socket}` : null;
}

/**
 * Which session `crewboss agent` reports to: `--notify`, else $CREWBOSS_NOTIFY, else the session whose
 * socket is in the environment. Inside a crewboss agent ($CREWBOSS_RUN_ID) the socket is never used:
 * it is not the launcher's. Returns {notify, source} (`source` names where it came from), or nulls.
 */
export function resolveNotify(flag, env = process.env) {
  if (flag) return { notify: flag, source: '--notify' };
  if (env[NOTIFY_ENV]) return { notify: env[NOTIFY_ENV], source: NOTIFY_ENV };
  if (!env[RUN_ID_ENV]) {
    const session = sessionFromEnv(env);
    if (session) return { notify: session, source: MESSAGING_SOCKET_ENV };
  }
  return { notify: null, source: null };
}

/** `env` without the session's messaging credentials: an agent's own Claude session creates its own. */
export function withoutSessionCredentials(env) {
  const clean = { ...env };
  delete clean[MESSAGING_SOCKET_ENV];
  delete clean[MESSAGING_TOKEN_ENV];
  return clean;
}
