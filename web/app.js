/**
 * Integrated web panel bootstrap: checks current session via /api/whoami (showing a
 * dedicated Login page when unauthenticated), fetches /api/schema and config_get,
 * filters navigation and controls by viewer role, opens one EventSource to /api/stream,
 * and mounts views.
 */
import { createApiClient } from './api.js';
import { createAuthController, isGroupVisible, visibleGroups } from './auth.js';
import { clearEl, el } from './forms.js';
import { buildUiModel } from './schema.js';
import { createEventStreamClient } from './stream.js';
import { renderApprovalsView } from './views/approvals.js';
import { renderConfigView } from './views/config.js';
import { renderDetailView, renderGroupView } from './views/generic.js';
import { renderModUiView } from './views/mod-ui.js';
import { renderModsView } from './views/mods.js';
import { renderOverviewView } from './views/overview.js';
import { renderRunDetailView } from './views/run-detail.js';
import { renderTeamChatView } from './views/team-chat.js';
import { renderUsageView } from './views/usage.js';
import { renderUsersView } from './views/users.js';

export function parseHashRoute(rawHash) {
  const cleaned = String(rawHash ?? '').replace(/^#/, '');
  const [pathPart, queryPart] = cleaned.split('?', 2);
  const query = new URLSearchParams(queryPart ?? '');
  const segments = pathPart.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });

  if (segments.length === 0) return { kind: 'overview' };
  if (segments[0] === 'chat') {
    if (segments[1] === 't' && segments[2]) {
      return { kind: 'chat', threadId: segments.slice(2).join('/') };
    }
    return { kind: 'chat', threadId: null };
  }
  if (segments[0] === 'mods' && segments[1]) {
    return { kind: 'mod-ui', modName: segments[1] };
  }
  if (segments[0] === 'run' && segments[1]) {
    return { kind: 'run', runId: segments[1] };
  }
  if (segments[0] === 'group' && segments[1]) {
    if (segments[2] === 'detail' && segments[3] !== undefined) {
      return { kind: 'detail', groupId: segments[1], itemId: segments[3], opMcp: query.get('op') };
    }
    return { kind: 'group', groupId: segments[1], opMcp: query.get('op') };
  }
  return { kind: 'overview' };
}

function initWebPanel() {
  const loginScreen = document.getElementById('login-screen');
  const shellEl = document.getElementById('app-shell');
  const navEl = document.getElementById('sidebar-nav');
  const mainEl = document.getElementById('main');
  const menuBtn = document.getElementById('menu-toggle');
  const viewerBadge = document.getElementById('viewer-badge');
  const logoutBtn = document.getElementById('logout-btn');
  const streamBadge = document.getElementById('stream-status');
  const authBanner = document.getElementById('auth-banner');

  let model = null;
  let viewer = null;
  let modUis = [];
  let coordinatorTeam = null;
  let activeCleanup = null;
  let activeView = null;

  const setMenuOpen = (open) => {
    shellEl.classList.toggle('nav-open', open);
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  menuBtn.addEventListener('click', () => {
    const isOpen = shellEl.classList.contains('nav-open');
    setMenuOpen(!isOpen);
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && shellEl.classList.contains('nav-open')) {
      setMenuOpen(false);
      menuBtn.focus();
    }
  });

  navEl.addEventListener('click', (ev) => {
    if (ev.target.closest('a')) setMenuOpen(false);
  });

  const api = createApiClient({
    onAuthError: (err) => {
      if (viewer) {
        stream.close();
        viewer = null;
        showLoginScreen({
          message: err.message,
          bootstrap: Boolean(err.payload?.bootstrap_required),
        });
      }
    },
  });
  const auth = createAuthController({ api });

  const stream = createEventStreamClient({ url: '/api/stream' });
  stream.onStatus((state) => {
    const map = {
      open: ['Live', 'badge badge-ok'],
      connecting: ['Connecting…', 'badge badge-neutral'],
      reconnecting: ['Reconnecting…', 'badge badge-warn'],
      closed: ['Offline', 'badge badge-danger'],
      idle: ['Idle', 'badge badge-neutral'],
    };
    const [text, cls] = map[state] ?? ['Idle', 'badge badge-neutral'];
    streamBadge.textContent = text;
    streamBadge.className = cls;
  });

  const teardownActiveView = () => {
    if (activeCleanup) {
      try { activeCleanup(); } catch { /* ignore */ }
      activeCleanup = null;
    }
    activeView = null;
  };

  const showLoginScreen = ({ message = null, bootstrap = false } = {}) => {
    teardownActiveView();
    shellEl.hidden = true;
    loginScreen.hidden = false;
    clearEl(loginScreen);

    const tokenInput = el('input', {
      id: 'login-token-input',
      type: 'password',
      className: 'input',
      placeholder: 'Paste your API token',
      autocomplete: 'off',
      required: true,
    });
    const errorEl = el('div', {
      className: 'alert alert-error',
      role: 'alert',
      hidden: !message,
      textContent: message ?? '',
    });
    const submitBtn = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Sign in' });
    const form = el('form', { className: 'op-form login-form', novalidate: true },
      el('div', { className: 'field' },
        el('label', { for: 'login-token-input', className: 'field-label', textContent: 'API token' }),
        tokenInput,
      ),
      errorEl,
      el('div', { className: 'form-actions' }, submitBtn),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errorEl.hidden = true;
      submitBtn.disabled = true;
      const outcome = await auth.login(tokenInput.value);
      submitBtn.disabled = false;
      if (!outcome.ok) {
        errorEl.textContent = outcome.state.error ?? 'Invalid token';
        errorEl.hidden = false;
        return;
      }
      viewer = outcome.state.user;
      await enterApp();
    });

    const card = el('section', { className: 'card login-card' },
      el('h1', { className: 'page-title', textContent: 'crewboss' }),
      bootstrap
        ? el('div', { className: 'alert alert-warn', role: 'status' },
          el('p', { textContent: 'No users exist yet. Create the first owner from the terminal:' }),
          el('pre', { className: 'code-block mono', textContent: 'crewboss user add <name> --role owner' }),
        )
        : el('p', { className: 'muted', textContent: 'Sign in with your user API token.' }),
      form,
    );
    loginScreen.appendChild(card);
    tokenInput.focus();
  };

  const updateViewerBar = () => {
    if (!viewer) {
      viewerBadge.hidden = true;
      logoutBtn.hidden = true;
      return;
    }
    viewerBadge.textContent = `${viewer.name} (${viewer.role})`;
    viewerBadge.hidden = false;
    logoutBtn.hidden = false;
  };

  logoutBtn.addEventListener('click', async () => {
    stream.close();
    await auth.logout();
    viewer = null;
    model = null;
    updateViewerBar();
    showLoginScreen();
  });

  const navigate = (hash, { silent = false } = {}) => {
    if (silent) {
      history.replaceState(null, '', hash);
      updateNavHighlight();
      return;
    }
    if (window.location.hash === hash) renderRoute();
    else window.location.hash = hash;
  };

  const applyConfigSummary = (configPayload) => {
    const resolved = configPayload?.resolved ?? {};
    modUis = Array.isArray(resolved.uis) ? resolved.uis : [];
    coordinatorTeam = resolved.coordinator_team ?? configPayload?.raw?.policy?.coordinator_team ?? null;
  };

  const renderNav = () => {
    clearEl(navEl);
    const viewerRole = viewer?.role ?? 'read';
    const topList = el('ul', { className: 'nav-list' },
      el('li', {}, el('a', { href: '#/', className: 'nav-link', dataset: { navKey: 'overview' }, textContent: 'Overview' })),
      el('li', {}, el('a', { href: '#/chat', className: 'nav-link', dataset: { navKey: 'chat' }, textContent: 'Conversation' })),
    );

    const nodes = [topList];

    if (modUis.length) {
      nodes.push(el('div', { className: 'nav-section-title', textContent: 'Mod UIs' }));
      const uiList = el('ul', { className: 'nav-list' });
      for (const ui of modUis) {
        uiList.appendChild(
          el('li', {},
            el('a', {
              href: `#/mods/${encodeURIComponent(ui.mod)}`,
              className: 'nav-link nav-link-mod',
              title: ui.description || ui.name || ui.mod,
              dataset: { navKey: `mod-ui:${ui.mod}` },
            },
            el('span', { className: 'nav-link-title', textContent: ui.name || ui.mod }),
            ui.description ? el('span', { className: 'nav-link-desc', textContent: ui.description }) : null),
          ),
        );
      }
      nodes.push(uiList);
    }

    const groupHeading = el('div', { className: 'nav-section-title', textContent: 'Groups' });
    const groupList = el('ul', { className: 'nav-list' });

    for (const group of visibleGroups(model, viewerRole)) {
      groupList.appendChild(
        el('li', {},
          el('a', {
            href: `#/group/${encodeURIComponent(group.id)}`,
            className: 'nav-link',
            dataset: { navKey: `group:${group.id}` },
            textContent: group.label,
          }),
        ),
      );
    }

    nodes.push(groupHeading, groupList);
    navEl.append(...nodes);
    updateNavHighlight();
  };

  const updateNavHighlight = () => {
    const route = parseHashRoute(window.location.hash);
    let activeKey = 'overview';
    if (route.kind === 'chat') activeKey = 'chat';
    else if (route.kind === 'mod-ui') activeKey = `mod-ui:${route.modName}`;
    else if (route.kind === 'run') activeKey = 'group:run';
    else if (route.kind === 'group' || route.kind === 'detail') activeKey = `group:${route.groupId}`;

    for (const link of navEl.querySelectorAll('.nav-link')) {
      const active = link.dataset.navKey === activeKey;
      link.classList.toggle('nav-link-active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  };

  const mountView = (view, kind = null) => {
    teardownActiveView();
    clearEl(mainEl);
    mainEl.classList.toggle('main-full', Boolean(view.fullBleed));
    mainEl.appendChild(view.element);
    activeCleanup = view.cleanup ?? null;
    activeView = { kind, view };
  };

  const renderRoute = () => {
    if (!model || !viewer) return;
    updateNavHighlight();
    const route = parseHashRoute(window.location.hash);
    const viewerRole = viewer.role;

    if (route.kind === 'chat' && activeView?.kind === 'chat' && typeof activeView.view.onRouteChange === 'function') {
      activeView.view.onRouteChange(route.threadId);
      return;
    }

    if (route.kind === 'overview') {
      mountView(renderOverviewView({ model, api, stream, viewer }), 'overview');
      return;
    }
    if (route.kind === 'chat') {
      mountView(renderTeamChatView({
        threadId: route.threadId,
        coordinatorTeam,
        viewer,
        model,
        api,
        stream,
        navigate,
      }), 'chat');
      return;
    }
    if (route.kind === 'mod-ui') {
      const modUi = modUis.find((u) => u.mod === route.modName) ?? null;
      mountView(renderModUiView({ modUi, modName: route.modName }), 'mod-ui');
      return;
    }
    if (route.kind === 'run') {
      mountView(renderRunDetailView({ runId: route.runId, model, api, stream, viewer }), 'run');
      return;
    }
    if (route.kind === 'detail') {
      if (route.groupId === 'run') {
        mountView(renderRunDetailView({ runId: route.itemId, model, api, stream, viewer }), 'run');
        return;
      }
      const group = model.groupsById.get(route.groupId);
      const detailOp = (route.opMcp ? model.operationsByMcp.get(route.opMcp) : null) ?? group?.primaryDetail;
      if (!group || !detailOp || !isGroupVisible(group, viewerRole)) {
        mountView({ element: el('div', { className: 'alert alert-error', role: 'alert', textContent: `Unknown or forbidden detail view for group "${route.groupId}".` }) });
        return;
      }
      mountView(renderDetailView({ group, detailOp, itemId: route.itemId, api, viewer, navigate }), 'detail');
      return;
    }
    if (route.kind === 'group') {
      const group = model.groupsById.get(route.groupId);
      if (!group || !isGroupVisible(group, viewerRole)) {
        mountView({ element: el('div', { className: 'alert alert-error', role: 'alert', textContent: `Unknown or forbidden group "${route.groupId}".` }) });
        return;
      }
      if (group.id === 'user') {
        mountView(renderUsersView({ group, model, api, viewer }), 'group');
        return;
      }
      if (group.id === 'approval') {
        mountView(renderApprovalsView({ group, model, api, stream, viewer }), 'group');
        return;
      }
      if (group.id === 'config') {
        mountView(renderConfigView({
          group,
          model,
          api,
          viewer,
          onConfigUpdated: (payload) => {
            applyConfigSummary(payload);
            renderNav();
          },
        }), 'group');
        return;
      }
      if (group.id === 'mod') {
        mountView(renderModsView({ group, model, api, viewer }), 'group');
        return;
      }
      if (group.id === 'usage') {
        mountView(renderUsageView({ group, model, api, viewer }), 'group');
        return;
      }
      mountView(renderGroupView({ group, api, viewer, navigate, activeListMcp: route.opMcp }), 'group');
    }
  };

  const enterApp = async () => {
    loginScreen.hidden = true;
    shellEl.hidden = false;
    authBanner.hidden = true;
    updateViewerBar();
    clearEl(mainEl);
    mainEl.appendChild(el('p', { className: 'muted', textContent: 'Loading schema…' }));
    try {
      const rawSchema = await api.getSchema();
      model = buildUiModel(rawSchema);
      const configOp = model.operationsByMcp.get('config_get');
      if (configOp) {
        try {
          applyConfigSummary(await api.callOperation(configOp, {}));
        } catch {
          // Non-fatal: navigation still works without mod UIs.
        }
      }
      renderNav();
      stream.connect();
      renderRoute();
    } catch (err) {
      if (err?.status === 401) {
        showLoginScreen({ message: err.message, bootstrap: Boolean(err.payload?.bootstrap_required) });
        return;
      }
      clearEl(mainEl);
      mainEl.appendChild(el('div', {
        className: 'alert alert-error',
        role: 'alert',
        textContent: `Could not load /api/schema: ${err.message ?? err}`,
      }));
    }
  };

  const bootstrap = async () => {
    const state = await auth.checkSession();
    if (state.status !== 'authenticated') {
      showLoginScreen({
        message: state.status === 'bootstrap' ? null : (state.error === 'authentication required' ? null : state.error),
        bootstrap: state.status === 'bootstrap',
      });
      return;
    }
    viewer = state.user;
    await enterApp();
  };

  window.addEventListener('hashchange', renderRoute);
  window.addEventListener('beforeunload', () => stream.close());
  bootstrap();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initWebPanel, { once: true });
  } else {
    initWebPanel();
  }
}
