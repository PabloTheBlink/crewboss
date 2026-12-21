/** Pure login/session controller. Authentication identifies the user; it does not gate operations. */
export function isGroupVisible(group) {
  return Boolean(group && Array.isArray(group.operations) && group.operations.length);
}

export function visibleGroups(model) {
  if (!model || !Array.isArray(model.groups)) return [];
  return model.groups.filter(isGroupVisible);
}

export function createAuthController({ api }) {
  let state = { status: 'unknown', user: null, error: null };
  const snapshot = () => ({ ...state });
  async function checkSession() {
    try {
      const user = await api.whoami();
      state = { status: 'authenticated', user, error: null };
    } catch (err) {
      const bootstrap = err?.status === 401 && Boolean(err.payload?.bootstrap_required);
      state = { status: bootstrap ? 'bootstrap' : 'unauthenticated', user: null, error: err?.message ?? 'Authentication required' };
    }
    return snapshot();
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
      state = { status: bootstrap ? 'bootstrap' : 'unauthenticated', user: null, error: err?.message ?? 'Invalid token' };
      return { ok: false, state: snapshot() };
    }
  }
  async function logout() {
    try { await api.logout(); } catch { /* Clear local session even if network fails. */ }
    api.setBearerToken?.(null);
    state = { status: 'unauthenticated', user: null, error: null };
    return snapshot();
  }
  return { get state() { return snapshot(); }, checkSession, login, logout };
}
