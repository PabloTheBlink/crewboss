/**
 * Integrated web panel bootstrap: fetches GET /api/schema and config_get, builds
 * navigation (including active mod UIs) and routes from the schema model, opens
 * one shared EventSource to /api/stream, and mounts views.
 */
import { createApiClient } from './api.js';
import { clearEl, el } from './forms.js';
import { buildUiModel } from './schema.js';
import { createEventStreamClient } from './stream.js';
import { renderConfigView } from './views/config.js';
import { renderDetailView, renderGroupView } from './views/generic.js';
import { renderModUiView } from './views/mod-ui.js';
import { renderModsView } from './views/mods.js';
import { renderOverviewView } from './views/overview.js';
import { renderRunDetailView } from './views/run-detail.js';
import { renderTeamChatView } from './views/team-chat.js';
import { renderUsageView } from './views/usage.js';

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
  const navEl = document.getElementById('sidebar-nav');
  const mainEl = document.getElementById('main');
  const menuBtn = document.getElementById('menu-toggle');
  const streamBadge = document.getElementById('stream-status');
  const authBanner = document.getElementById('auth-banner');
  const shellEl = document.getElementById('app-shell');

  let model = null;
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

  const showAuthBanner = (message) => {
    clearEl(authBanner);
    const tokenInput = el('input', {
      id: 'auth-token-input',
      type: 'password',
      className: 'input',
      placeholder: 'Bearer token',
      autocomplete: 'off',
    });
    const form = el('form', { className: 'auth-form' },
      el('label', { for: 'auth-token-input', className: 'field-label', textContent: 'Token' }),
      tokenInput,
      el('button', { type: 'submit', className: 'btn btn-primary btn-sm', textContent: 'Authenticate' }),
    );
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      api.setBearerToken(tokenInput.value);
      authBanner.hidden = true;
      await bootstrap();
    });
    authBanner.append(
      el('p', { className: 'auth-msg', textContent: `Authentication required (${message}). Open the tokenized URL printed by crewboss serve, or enter a Bearer token:` }),
      form,
    );
    authBanner.hidden = false;
  };

  const api = createApiClient({
    onAuthError: (err) => showAuthBanner(err.message),
  });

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

    for (const group of model.groups) {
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
    if (activeCleanup) {
      try { activeCleanup(); } catch { /* ignore */ }
      activeCleanup = null;
    }
    clearEl(mainEl);
    mainEl.classList.toggle('main-full', Boolean(view.fullBleed));
    mainEl.appendChild(view.element);
    activeCleanup = view.cleanup ?? null;
    activeView = { kind, view };
  };

  const renderRoute = () => {
    if (!model) return;
    updateNavHighlight();
    const route = parseHashRoute(window.location.hash);

    if (route.kind === 'chat' && activeView?.kind === 'chat' && typeof activeView.view.onRouteChange === 'function') {
      activeView.view.onRouteChange(route.threadId);
      return;
    }

    if (route.kind === 'overview') {
      mountView(renderOverviewView({ model, api, stream }), 'overview');
      return;
    }
    if (route.kind === 'chat') {
      mountView(renderTeamChatView({
        threadId: route.threadId,
        coordinatorTeam,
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
      mountView(renderRunDetailView({ runId: route.runId, model, api, stream }), 'run');
      return;
    }
    if (route.kind === 'detail') {
      if (route.groupId === 'run') {
        mountView(renderRunDetailView({ runId: route.itemId, model, api, stream }), 'run');
        return;
      }
      const group = model.groupsById.get(route.groupId);
      const detailOp = (route.opMcp ? model.operationsByMcp.get(route.opMcp) : null) ?? group?.primaryDetail;
      if (!group || !detailOp) {
        mountView({ element: el('div', { className: 'alert alert-error', role: 'alert', textContent: `Unknown detail view for group "${route.groupId}".` }) });
        return;
      }
      mountView(renderDetailView({ group, detailOp, itemId: route.itemId, api, navigate }), 'detail');
      return;
    }
    if (route.kind === 'group') {
      const group = model.groupsById.get(route.groupId);
      if (!group) {
        mountView({ element: el('div', { className: 'alert alert-error', role: 'alert', textContent: `Unknown group "${route.groupId}".` }) });
        return;
      }
      if (group.id === 'config') {
        mountView(renderConfigView({
          group,
          model,
          api,
          onConfigUpdated: (payload) => {
            applyConfigSummary(payload);
            renderNav();
          },
        }), 'group');
        return;
      }
      if (group.id === 'mod') {
        mountView(renderModsView({ group, model, api }), 'group');
        return;
      }
      if (group.id === 'usage') {
        mountView(renderUsageView({ group, model, api }), 'group');
        return;
      }
      mountView(renderGroupView({ group, api, navigate, activeListMcp: route.opMcp }), 'group');
    }
  };

  const bootstrap = async () => {
    clearEl(mainEl);
    mainEl.appendChild(el('p', { className: 'muted', textContent: 'Loading schema…' }));
    try {
      const rawSchema = await api.getSchema();
      authBanner.hidden = true;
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
      clearEl(mainEl);
      mainEl.appendChild(el('div', {
        className: 'alert alert-error',
        role: 'alert',
        textContent: `Could not load /api/schema: ${err.message ?? err}`,
      }));
    }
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
