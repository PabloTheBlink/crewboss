/**
 * Purpose-built Team Conversation view: thread from team_messages, composer via team_say,
 * and live SSE message appending. Responsive down to 360px phones.
 */
import { clearEl, el } from '../forms.js';

/** Pure helper: check whether an SSE message event belongs to a team's conversation thread. */
export function isTeamConversationMessage(event, teamId) {
  if (!event || !teamId) return false;
  return event.owner_kind === 'team'
    && String(event.owner_id) === String(teamId)
    && event.kind !== 'wake';
}

/** Pure helper: append a message to a thread array without duplicating by id. */
export function appendUniqueMessage(messages, incoming) {
  if (!incoming) return messages;
  if (incoming.id !== undefined && messages.some((m) => m.id === incoming.id)) {
    return messages;
  }
  return [...messages, incoming];
}

function formatTimestamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

export function renderTeamChatView({ teamId = null, model, api, stream, navigate }) {
  const listOp = model.operationsByMcp.get('team_list');
  const messagesOp = model.operationsByMcp.get('team_messages');
  const sayOp = model.operationsByMcp.get('team_say');

  const root = el('div', { className: 'chat-layout' });
  const teamSelect = el('select', { id: 'chat-team-select', className: 'input chat-team-select' });
  const teamLabel = el('label', { for: 'chat-team-select', className: 'field-label', textContent: 'Team' });
  const detailLink = el('a', { href: '#/group/team', className: 'btn btn-sm', textContent: 'Team details', hidden: true });

  const header = el('div', { className: 'page-header chat-header' },
    el('div', {},
      el('h1', { className: 'page-title', textContent: 'Team conversation' }),
    ),
    el('div', { className: 'chat-picker' }, teamLabel, teamSelect, detailLink),
  );

  const errorBox = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const thread = el('div', { className: 'chat-thread', role: 'log', 'aria-live': 'polite', 'aria-label': 'Team messages' });

  const authorInput = el('input', {
    id: 'chat-author',
    type: 'text',
    className: 'input',
    placeholder: 'Optional author name',
    maxlength: '80',
  });
  const textInput = el('textarea', {
    id: 'chat-text',
    className: 'input textarea',
    rows: 3,
    required: true,
    placeholder: 'Write a message to the team lead…',
  });
  const sendBtn = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Send' });

  const composer = el('form', { className: 'chat-composer card', novalidate: true },
    el('div', { className: 'chat-composer-fields' },
      el('div', { className: 'field' },
        el('label', { for: 'chat-text', className: 'field-label', textContent: 'Message *' }),
        textInput,
      ),
      el('div', { className: 'chat-composer-row' },
        el('div', { className: 'field chat-author-field' },
          el('label', { for: 'chat-author', className: 'field-label', textContent: 'Author' }),
          authorInput,
        ),
        sendBtn,
      ),
    ),
  );

  root.append(header, errorBox, thread, composer);

  let disposed = false;
  let teams = [];
  let activeTeam = null;
  let messages = [];

  const showError = (msg) => {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  };

  const renderMessageBubble = (m) => {
    const isIncoming = m.direction === 'in';
    const meta = [
      m.author || (isIncoming ? 'User' : (activeTeam?.name ?? 'Team')),
      m.kind && m.kind !== 'message' ? m.kind : null,
      m.origin ? `[${m.origin}]` : null,
      formatTimestamp(m.at),
    ].filter(Boolean).join(' · ');

    return el('article', {
      className: isIncoming ? 'chat-msg chat-msg-in' : 'chat-msg chat-msg-out',
    },
    el('header', { className: 'chat-msg-meta', textContent: meta }),
    el('div', { className: 'chat-msg-text', textContent: m.text ?? '' }),
    );
  };

  const renderThread = ({ scroll = false } = {}) => {
    clearEl(thread);
    if (!activeTeam) {
      thread.appendChild(el('p', { className: 'muted empty-state', textContent: 'No team selected.' }));
      return;
    }
    if (!messages.length) {
      thread.appendChild(el('p', { className: 'muted empty-state', textContent: `No messages yet with ${activeTeam.name}.` }));
      return;
    }
    for (const m of messages) {
      thread.appendChild(renderMessageBubble(m));
    }
    if (scroll) {
      thread.scrollTop = thread.scrollHeight;
    }
  };

  const loadMessages = async () => {
    if (!activeTeam || !messagesOp || disposed) return;
    showError('');
    clearEl(thread);
    thread.appendChild(el('p', { className: 'muted', textContent: 'Loading conversation…' }));
    try {
      const data = await api.callOperation(messagesOp, { id: activeTeam.id, limit: 100 });
      if (disposed) return;
      messages = Array.isArray(data) ? data : [];
      renderThread({ scroll: true });
    } catch (err) {
      if (disposed) return;
      showError(err.message ?? String(err));
    }
  };

  const selectTeam = (ref) => {
    activeTeam = teams.find((t) => String(t.id) === String(ref) || t.name === ref) ?? teams[0] ?? null;
    if (activeTeam) {
      teamSelect.value = activeTeam.id;
      detailLink.href = `#/group/team/detail/${encodeURIComponent(activeTeam.id)}`;
      detailLink.hidden = false;
      sendBtn.disabled = false;
      loadMessages();
    } else {
      detailLink.hidden = true;
      sendBtn.disabled = true;
      messages = [];
      renderThread();
    }
  };

  teamSelect.addEventListener('change', () => {
    const id = teamSelect.value;
    if (id) {
      navigate(`#/team/${encodeURIComponent(id)}/chat`, { silent: true });
      selectTeam(id);
    }
  });

  composer.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!activeTeam || !sayOp) return;
    showError('');
    const text = textInput.value;
    const author = authorInput.value.trim();
    const payload = { id: activeTeam.id, text, ...(author ? { author } : {}) };
    sendBtn.disabled = true;
    try {
      const sent = await api.callOperation(sayOp, payload);
      if (disposed) return;
      textInput.value = '';
      messages = appendUniqueMessage(messages, sent);
      renderThread({ scroll: true });
      textInput.focus();
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    } finally {
      if (!disposed) sendBtn.disabled = false;
    }
  });

  const unsubMessage = stream.subscribe('message', (event) => {
    if (disposed || !activeTeam) return;
    if (!isTeamConversationMessage(event, activeTeam.id)) return;
    const prevLen = messages.length;
    messages = appendUniqueMessage(messages, event);
    if (messages.length !== prevLen) {
      renderThread({ scroll: true });
    }
  });

  const init = async () => {
    if (!listOp) return;
    try {
      const data = await api.callOperation(listOp, {});
      if (disposed) return;
      teams = Array.isArray(data) ? data : [];
      clearEl(teamSelect);
      if (!teams.length) {
        teamSelect.appendChild(el('option', { value: '', textContent: 'No teams' }));
        selectTeam(null);
        return;
      }
      for (const team of teams) {
        teamSelect.appendChild(el('option', { value: team.id, textContent: `${team.name} (${team.id})` }));
      }
      selectTeam(teamId);
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    }
  };

  init();

  return {
    element: root,
    cleanup: () => {
      disposed = true;
      unsubMessage();
    },
  };
}
