/**
 * Pure, DOM-free panel authentication and role-based visibility helpers.
 * Imported by web/app.js, views, and node:test directly.
 */

export const ROLES = ['read', 'operator', 'owner'];
export const ROLE_RANK = Object.freeze({ read: 0, operator: 1, owner: 2 });

/** True when `viewerRole` meets or exceeds `requiredRole`. */
export function hasRole(viewerRole, requiredRole) {
  if (!(viewerRole in ROLE_RANK) || !(requiredRole in ROLE_RANK)) return false;
  return ROLE_RANK[viewerRole] >= ROLE_RANK[requiredRole];
}

/** True when a viewer with `viewerRole` is permitted to invoke `op`. */
export function canUseOperation(op, viewerRole) {
  if (!op) return false;
  const required = op.role ?? (op.readOnly ? 'read' : 'operator');
  return hasRole(viewerRole, required);
}

/** True when at least one operation in `group` is accessible to `viewerRole`. */
export function isGroupVisible(group, viewerRole) {
  if (!group || !Array.isArray(group.operations)) return false;
  return group.operations.some((op) => canUseOperation(op, viewerRole));
}

/** Return the ordered subset of model groups visible to `viewerRole`. */
export function visibleGroups(model, viewerRole) {
  if (!model || !Array.isArray(model.groups)) return [];
  return model.groups.filter((g) => isGroupVisible(g, viewerRole));
}

/**
 * Pure login / session controller around an API client.
 * Tracks `{ status: 'unknown' | 'authenticated' | 'unauthenticated' | 'bootstrap', user, error }`.
 */
export function createAuthController({ api }) {
  let state = { status: 'unknown', user: null, error: null };

  const snapshot = () => ({ ...state });

  async function checkSession() {
    try {
      const user = await api.whoami();
      state = { status: 'authenticated', user, error: null };
      return snapshot();
    } catch (err) {
      if (err?.status === 401) {
        const bootstrap = Boolean(err.payload?.bootstrap_required);
        state = {
          status: bootstrap ? 'bootstrap' : 'unauthenticated',
          user: null,
          error: err.message ?? 'Authentication required',
        };
        return snapshot();
      }
      state = { status: 'unauthenticated', user: null, error: err?.message ?? String(err) };
      return snapshot();
    }
  }

  async function login(rawToken) {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      state = { status: state.status === 'bootstrap' ? 'bootstrap' : 'unauthenticated', user: null, error: 'Please paste an API token.' };
      return { ok: false, state: snapshot() };
    }
    try {
      const user = await api.login(token);
      state = { status: 'authenticated', user, error: null };
      return { ok: true, state: snapshot() };
    } catch (err) {
      const bootstrap = Boolean(err?.payload?.bootstrap_required);
      state = {
        status: bootstrap ? 'bootstrap' : 'unauthenticated',
        user: null,
        error: err?.message ?? 'Invalid token',
      };
      return { ok: false, state: snapshot() };
    }
  }

  async function logout() {
    try {
      await api.logout();
    } catch {
      // Clear local session state even if network fails.
    }
    api.setBearerToken?.(null);
    state = { status: 'unauthenticated', user: null, error: null };
    return snapshot();
  }

  return {
    get state() { return snapshot(); },
    checkSession,
    login,
    logout,
  };
}
