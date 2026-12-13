/**
 * Embedded mod UI page view: mounts an active mod's UI inside the panel shell
 * in a full-height same-origin iframe pointing to /mods/<mod>/, with an
 * "Open full screen" link.
 */
import { el } from '../forms.js';

export function renderModUiView({ modUi, modName }) {
  if (!modUi) {
    return {
      element: el('div', {
        className: 'alert alert-error',
        role: 'alert',
        textContent: `Mod UI "${modName}" is not active.`,
      }),
      fullBleed: false,
      cleanup: () => {},
    };
  }

  const src = modUi.path || `/mods/${encodeURIComponent(modUi.mod)}/`;
  const root = el('div', { className: 'mod-ui-view' },
    el('header', { className: 'mod-ui-bar' },
      el('div', { className: 'mod-ui-meta' },
        el('h1', { className: 'mod-ui-title', textContent: modUi.name || modUi.mod }),
        modUi.description ? el('span', { className: 'mod-ui-desc muted small', textContent: modUi.description }) : null,
      ),
      el('a', {
        href: src,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'btn btn-sm',
        textContent: 'Open full screen',
      }),
    ),
    el('iframe', {
      src,
      title: modUi.name || modUi.mod,
      className: 'mod-ui-frame',
    }),
  );

  return {
    element: root,
    fullBleed: true,
    cleanup: () => {},
  };
}
