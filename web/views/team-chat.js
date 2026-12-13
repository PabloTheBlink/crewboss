/**
 * Purpose-built Conversation view replacing crewboss-chat:
 * - Threads list: teams first (coordinator team first, then by latest activity),
 *   then interactive session threads with events in the last 24h.
 * - Responsive: list first -> thread on phone (browser back returns to list via hash),
 *   side by side on desktop, no horizontal scroll at 360px.
 * - Team header from one registry read operation (`team_overview`): goal, metric latest
 *   vs previous, members' completed work today, pending questions, pending role proposals
 *   with inline Approve/Reject, Pause/Resume, and working indicator.
 * - Messages: human, team, and member messages by default; Activity toggle per thread
 *   (in localStorage) adds compact round, agent, and system activity; live SSE updates.
 * - Composer: pure parsed syntax for plain text, @Member, @Team, @persona, @persona#id,
 *   replies, team question Yes/No buttons, session read-only enforcement, and viewer name.
 */
import { clearEl, el } from '../forms.js';
import {
  buildTeamHeaderModel,
  buildThreadList,
  filterThreadItems,
  getActivityPref,
  getReadCursor,
  getViewerName,
  isConversationItem,
  isInteractiveSessionNotify,
  isThreadUnread,
  makeSystemNotice,
  markAllThreadsRead,
  markThreadRead,
  mentionSuggestions,
  mergeThreadItems,
  normalizeMemberMessage,
  normalizeRoundItem,
  normalizeRunEvent,
  normalizeTeamMessage,
  parseComposerInput,
  parseThreadId,
  setActivityPref,
  setViewerName,
  sessionThreadId,
  teamThreadId,
} from '../chat-model.js';

function getStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function isDesktopViewport() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(min-width: 900px)').matches
    : true;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatListTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? formatTime(iso)
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function threadHash(threadId) {
  return threadId ? `#/chat/t/${encodeURIComponent(threadId)}` : '#/chat';
}

export function renderTeamChatView({
  threadId = null,
  coordinatorTeam = null,
  model,
  api,
  stream,
  navigate,
}) {
  const storage = getStorage();

  const teamListOp = model.operationsByMcp.get('team_list');
  const teamAddOp = model.operationsByMcp.get('team_add');
  const teamOverviewOp = model.operationsByMcp.get('team_overview');
  const teamMessagesOp = model.operationsByMcp.get('team_messages');
  const teamSayOp = model.operationsByMcp.get('team_say');
  const teamPauseOp = model.operationsByMcp.get('team_pause');
  const teamResumeOp = model.operationsByMcp.get('team_resume');
  const memberListOp = model.operationsByMcp.get('member_list');
  const memberMessagesOp = model.operationsByMcp.get('member_messages');
  const memberSayOp = model.operationsByMcp.get('member_say');
  const personasListOp = model.operationsByMcp.get('personas_list');
  const eventsOp = model.operationsByMcp.get('events');
  const taskRunsOp = model.operationsByMcp.get('task_runs');
  const runsListOp = model.operationsByMcp.get('runs_list');
  const runShowOp = model.operationsByMcp.get('run_show');
  const agentStartOp = model.operationsByMcp.get('agent_start');
  const runSayOp = model.operationsByMcp.get('say');
  const runStopOp = model.operationsByMcp.get('run_stop');
  const statusOp = model.operationsByMcp.get('status');
  const proposalApproveOp = model.operationsByMcp.get('proposal_approve');
  const proposalRejectOp = model.operationsByMcp.get('proposal_reject');

  // ---- State ----
  let disposed = false;
  let teams = [];
  let members = [];
  let personas = [];
  let allEvents = [];
  let runningRuns = [];
  let threads = [];
  let activeThreadId = threadId;
  let activeOverview = null;
  let activeItems = [];
  let showActivity = false;
  let replyTarget = null;
  let viewerName = getViewerName(storage);
  let switchToken = 0;
  let sysSeq = 0;
  let teamActionBusy = false;
  let activeSuggestionIdx = -1;

  // Cache of run metadata (`runId -> { id, kind, name, team_id, member_id, notify }`)
  const runMeta = new Map();
  // Extra unread counts accumulated live while another thread is open
  const liveUnreadBump = new Map();

  // ---- Layout DOM ----
  const root = el('div', { className: 'conv-shell' });

  // Sidebar: threads list + "+" create team + Mark all read + Viewer name setting
  const addTeamBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-primary',
    'aria-label': 'Create team',
    title: 'Create team',
    textContent: '+',
  });
  const markAllReadBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    textContent: 'Mark all read',
  });
  const threadListNav = el('nav', {
    className: 'conv-thread-list',
    'aria-label': 'Conversation threads',
  });

  const viewerNameDisplay = el('span', { className: 'conv-viewer-value', textContent: viewerName });
  const viewerEditBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    textContent: 'Edit',
    'aria-label': 'Edit your display name',
  });
  const viewerInput = el('input', {
    id: 'conv-viewer-input',
    type: 'text',
    className: 'input conv-viewer-input',
    maxlength: '80',
    value: viewerName,
    'aria-label': 'Your display name',
  });
  const viewerForm = el('form', { className: 'conv-viewer-form', hidden: true },
    el('label', { for: 'conv-viewer-input', className: 'sr-only', textContent: 'Display name' }),
    viewerInput,
    el('button', { type: 'submit', className: 'btn btn-sm btn-primary', textContent: 'Save' }),
    el('button', {
      type: 'button',
      className: 'btn btn-sm',
      textContent: 'Cancel',
      onClick: () => {
        viewerForm.hidden = true;
        viewerSummaryRow.hidden = false;
      },
    }),
  );
  const viewerSummaryRow = el('div', { className: 'conv-viewer-row' },
    el('span', { className: 'muted small' }, 'Posting as ', viewerNameDisplay),
    viewerEditBtn,
  );
  const sidebarFooter = el('div', { className: 'conv-sidebar-footer' }, viewerSummaryRow, viewerForm);

  const sidebar = el('aside', { className: 'conv-sidebar' },
    el('header', { className: 'conv-sidebar-header' },
      el('h1', { className: 'conv-sidebar-title', textContent: 'Threads' }),
      el('div', { className: 'inline-actions' }, markAllReadBtn, addTeamBtn),
    ),
    threadListNav,
    sidebarFooter,
  );

  // Thread pane
  const backBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm conv-back-btn',
    'aria-label': 'Back to threads',
    textContent: '‹ Threads',
  });
  const threadTitleEl = el('h2', { className: 'conv-thread-title', textContent: 'Select a thread' });
  const threadSubtitleEl = el('span', { className: 'conv-thread-subtitle muted small' });
  const workingBadgeEl = el('span', { className: 'badge badge-warn conv-working-badge', hidden: true });
  const pauseBtn = el('button', { type: 'button', className: 'btn btn-sm', hidden: true, textContent: 'Pause' });
  const activityBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    'aria-pressed': 'false',
    hidden: true,
    textContent: 'Activity',
  });
  const teamDetailsLink = el('a', {
    href: '#/group/team',
    className: 'btn btn-sm',
    hidden: true,
    textContent: 'Details',
  });

  const threadHeaderBar = el('header', { className: 'conv-thread-header' },
    el('div', { className: 'conv-thread-header-left' },
      backBtn,
      el('div', { className: 'conv-thread-heading' },
        el('div', { className: 'conv-thread-title-row' }, threadTitleEl, workingBadgeEl),
        threadSubtitleEl,
      ),
    ),
    el('div', { className: 'conv-thread-actions' }, pauseBtn, activityBtn, teamDetailsLink),
  );

  const teamSummaryDetails = el('details', { className: 'conv-team-summary', hidden: true, open: true });
  const teamSummaryLabel = el('summary', { className: 'conv-team-summary-toggle', textContent: 'Team overview' });
  const teamSummaryBody = el('div', { className: 'conv-team-summary-body' });
  teamSummaryDetails.append(teamSummaryLabel, teamSummaryBody);

  const errorBox = el('div', { className: 'alert alert-error conv-alert', role: 'alert', hidden: true });
  const workingBar = el('div', { className: 'conv-notice conv-notice-warn', role: 'status', hidden: true });
  const pausedBanner = el('div', {
    className: 'conv-notice conv-notice-warn',
    role: 'status',
    hidden: true,
    textContent: 'This team is paused. Messages sent now will be read when resumed.',
  });
  const sessionBanner = el('div', {
    className: 'conv-notice conv-notice-neutral',
    role: 'status',
    hidden: true,
    textContent: 'Read-only session thread: reply to an agent message or use @persona#id to answer.',
  });

  const messagesHost = el('div', {
    className: 'conv-messages',
    role: 'log',
    'aria-live': 'polite',
    'aria-label': 'Conversation messages',
  });

  // Composer
  const suggestionsBox = el('div', {
    className: 'conv-suggestions',
    role: 'listbox',
    'aria-label': 'Mention suggestions',
    hidden: true,
  });
  const replyChipLabel = el('span', { className: 'conv-reply-label' });
  const cancelReplyBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    'aria-label': 'Cancel reply',
    textContent: '×',
  });
  const replyChip = el('div', { className: 'conv-reply-chip', hidden: true }, replyChipLabel, cancelReplyBtn);

  const composerInput = el('textarea', {
    id: 'conv-composer-input',
    className: 'input conv-textarea',
    rows: 2,
    maxlength: '10000',
    placeholder: 'Message team… Use @Member, @persona, or @persona#id',
    'aria-label': 'Message',
  });
  const sendBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary conv-send-btn',
    textContent: 'Send',
    disabled: true,
  });
  const composerForm = el('form', { className: 'conv-composer', novalidate: true },
    suggestionsBox,
    replyChip,
    el('div', { className: 'conv-composer-row' },
      el('label', { for: 'conv-composer-input', className: 'sr-only', textContent: 'Message' }),
      composerInput,
      sendBtn,
    ),
  );

  const threadPane = el('section', { className: 'conv-pane', 'aria-label': 'Selected conversation' },
    threadHeaderBar,
    teamSummaryDetails,
    workingBar,
    errorBox,
    pausedBanner,
    sessionBanner,
    messagesHost,
    composerForm,
  );

  // Create team dialog
  const teamNameInput = el('input', {
    id: 'conv-new-team-name',
    type: 'text',
    className: 'input',
    required: true,
    maxlength: '80',
    autocomplete: 'off',
  });
  const teamGoalInput = el('textarea', {
    id: 'conv-new-team-goal',
    className: 'input textarea',
    rows: 2,
    maxlength: '1000',
  });
  const teamLeadInput = el('input', {
    id: 'conv-new-team-lead',
    type: 'text',
    className: 'input',
    maxlength: '80',
    placeholder: 'Defaults to team name',
    autocomplete: 'off',
  });
  const teamRoleInput = el('input', {
    id: 'conv-new-team-role',
    type: 'text',
    className: 'input',
    placeholder: 'Optional persona name',
    autocomplete: 'off',
  });
  const teamDialogError = el('div', { className: 'alert alert-error', role: 'alert', hidden: true });
  const teamDialogSubmit = el('button', { type: 'submit', className: 'btn btn-primary', textContent: 'Create team' });
  const teamDialogCancel = el('button', { type: 'button', className: 'btn', textContent: 'Cancel' });
  const teamDialogForm = el('form', { className: 'op-form', novalidate: true },
    el('h2', { className: 'section-title', textContent: 'New team' }),
    el('div', { className: 'field' },
      el('label', { for: 'conv-new-team-name', className: 'field-label', textContent: 'Name *' }),
      teamNameInput,
    ),
    el('div', { className: 'field' },
      el('label', { for: 'conv-new-team-goal', className: 'field-label', textContent: 'Goal' }),
      teamGoalInput,
    ),
    el('div', { className: 'field' },
      el('label', { for: 'conv-new-team-lead', className: 'field-label', textContent: 'Lead' }),
      teamLeadInput,
    ),
    el('div', { className: 'field' },
      el('label', { for: 'conv-new-team-role', className: 'field-label', textContent: 'Lead role' }),
      teamRoleInput,
    ),
    teamDialogError,
    el('div', { className: 'confirm-actions' }, teamDialogCancel, teamDialogSubmit),
  );
  const teamDialog = el('dialog', { className: 'confirm-dialog conv-team-dialog', 'aria-label': 'Create team' }, teamDialogForm);

  root.append(sidebar, threadPane, teamDialog);

  // ---- Helpers ----

  const showError = (msg) => {
    errorBox.textContent = msg ?? '';
    errorBox.hidden = !msg;
  };

  const getActiveThread = () => threads.find((t) => t.id === activeThreadId) ?? null;

  const teamMembersFor = (teamId) => members.filter((m) => String(m.team_id) === String(teamId));

  const resolveRunThreadId = (meta) => {
    if (!meta) return null;
    if (meta.team_id) return teamThreadId(meta.team_id);
    if (meta.member_id) {
      const m = members.find((item) => String(item.id) === String(meta.member_id));
      if (m?.team_id) return teamThreadId(m.team_id);
    }
    if (typeof meta.notify === 'string') {
      if (meta.notify.startsWith('team:')) return teamThreadId(meta.notify.slice(5));
      if (meta.notify.startsWith('member:')) {
        const m = members.find((item) => String(item.id) === meta.notify.slice(7));
        if (m?.team_id) return teamThreadId(m.team_id);
      }
      if (isInteractiveSessionNotify(meta.notify)) return sessionThreadId(meta.notify.trim());
    }
    return null;
  };

  const recomputeThreads = () => {
    threads = buildThreadList({
      teams,
      events: allEvents,
      runningRuns,
      members,
      coordinatorTeam,
    });
    renderThreadList();
    updateThreadHeader();
  };

  const isNearBottom = () => (
    messagesHost.scrollHeight - messagesHost.scrollTop - messagesHost.clientHeight < 96
  );

  const scrollToBottom = () => {
    messagesHost.scrollTop = messagesHost.scrollHeight;
  };

  const latestItemNumericId = () => {
    const t = getActiveThread();
    let maxId = t?.lastMessageId || 0;
    for (const item of activeItems) {
      if (t?.kind === 'session' || isConversationItem(item)) {
        if (item.numericId > maxId) maxId = item.numericId;
      }
    }
    return maxId;
  };

  const markActiveRead = () => {
    if (!activeThreadId) return;
    liveUnreadBump.delete(activeThreadId);
    markThreadRead(storage, activeThreadId, latestItemNumericId());
    renderThreadList();
  };

  // ---- Rendering ----

  const renderThreadList = () => {
    clearEl(threadListNav);
    if (!threads.length) {
      threadListNav.appendChild(el('p', { className: 'muted small conv-empty-list', textContent: 'No teams or recent sessions yet. Use + to create a team.' }));
      return;
    }
    const teamGroup = threads.filter((t) => t.kind === 'team');
    const sessionGroup = threads.filter((t) => t.kind === 'session');

    const appendGroup = (label, list) => {
      if (!list.length) return;
      threadListNav.appendChild(el('div', { className: 'conv-list-section', textContent: label }));
      for (const t of list) {
        const active = t.id === activeThreadId;
        const readCursor = getReadCursor(storage, t.id);
        const unread = !active && (isThreadUnread(t, readCursor) || (liveUnreadBump.get(t.id) || 0) > 0);
        const unreadCount = liveUnreadBump.get(t.id) || 0;

        const badges = [];
        if (t.isCoordinator) badges.push(el('span', { className: 'badge badge-ok', textContent: 'Coordinator' }));
        if (t.paused) badges.push(el('span', { className: 'badge badge-paused', textContent: 'Paused' }));
        if (t.workingCount > 0) badges.push(el('span', { className: 'badge badge-warn', textContent: `${t.workingCount} working` }));

        const trailing = el('div', { className: 'conv-thread-trailing' },
          t.lastActivityAt ? el('time', { className: 'conv-thread-time', dateTime: t.lastActivityAt, textContent: formatListTime(t.lastActivityAt) }) : null,
          unread ? el('span', {
            className: 'conv-unread-dot',
            'aria-label': unreadCount > 1 ? `${unreadCount} unread messages` : 'Unread messages',
            textContent: unreadCount > 1 ? (unreadCount > 99 ? '99+' : String(unreadCount)) : '',
          }) : null,
        );

        const itemBtn = el('button', {
          type: 'button',
          className: `conv-thread-item${active ? ' conv-thread-item-active' : ''}${unread ? ' conv-thread-item-unread' : ''}`,
          'aria-current': active ? 'true' : undefined,
          onClick: () => {
            navigate(threadHash(t.id));
          },
        },
        el('div', { className: 'conv-thread-main' },
          el('div', { className: 'conv-thread-name-row' },
            el('span', { className: 'conv-thread-name', textContent: t.title }),
            ...badges,
          ),
          t.subtitle ? el('div', { className: 'conv-thread-preview', textContent: t.subtitle }) : null,
        ),
        trailing);

        threadListNav.appendChild(itemBtn);
      }
    };

    appendGroup('Teams', teamGroup);
    appendGroup('Recent sessions (24h)', sessionGroup);
  };

  const renderTeamSummary = () => {
    clearEl(teamSummaryBody);
    const active = getActiveThread();
    if (!active || active.kind !== 'team' || !activeOverview) {
      teamSummaryDetails.hidden = true;
      return;
    }
    teamSummaryDetails.hidden = false;
    const hdr = buildTeamHeaderModel(activeOverview);
    const summaryParts = [
      hdr.hasGoal ? hdr.goal : 'No goal set',
      hdr.metric ? `${hdr.metric.name}: ${hdr.metric.latest ?? '—'}` : null,
      hdr.questions.length ? `${hdr.questions.length} question${hdr.questions.length === 1 ? '' : 's'}` : null,
      hdr.proposals.length ? `${hdr.proposals.length} proposal${hdr.proposals.length === 1 ? '' : 's'}` : null,
    ].filter(Boolean);
    teamSummaryLabel.textContent = `Team overview · ${summaryParts.join(' · ')}`;

    const line = (label, value) => el('div', { className: 'conv-summary-row' },
      el('strong', { className: 'conv-summary-label', textContent: `${label}: ` }),
      el('span', { textContent: value }),
    );

    teamSummaryBody.appendChild(line('Goal', hdr.goal));
    if (hdr.metric) {
      const mText = hdr.metric.error
        ? `${hdr.metric.summaryText} · error: ${hdr.metric.error}`
        : hdr.metric.summaryText;
      teamSummaryBody.appendChild(line(hdr.metric.name, mText));
    } else {
      teamSummaryBody.appendChild(line('Metric', 'None'));
    }

    if (hdr.members.length) {
      const memberList = el('div', { className: 'conv-summary-group' });
      for (const m of hdr.members) {
        const row = el('div', { className: 'conv-summary-row' },
          el('strong', { className: 'conv-summary-label', textContent: `${m.label}: ` }),
          el('span', {
            textContent: m.lead
              ? (m.todayCount > 0 ? m.todaySummary : (m.lastSuccessfulSummary || 'No completed work today'))
              : m.todaySummary,
          }),
          m.lead && m.latestFailedAt
            ? el('span', { className: 'badge badge-danger conv-inline-badge', textContent: `last attempt failed · ${formatListTime(m.latestFailedAt)}` })
            : null,
        );
        memberList.appendChild(row);
      }
      teamSummaryBody.appendChild(memberList);
    }

    if (hdr.questions.length) {
      const qGroup = el('div', { className: 'conv-summary-group' });
      for (const q of hdr.questions) {
        qGroup.appendChild(line('Pending question', q.task ? `${q.task}: ${q.text}` : q.text));
      }
      teamSummaryBody.appendChild(qGroup);
    }

    if (hdr.proposals.length) {
      const pGroup = el('div', { className: 'conv-summary-group' });
      for (const p of hdr.proposals) {
        const approveBtn = el('button', {
          type: 'button',
          className: 'btn btn-sm btn-primary',
          textContent: 'Approve',
        });
        const rejectBtn = el('button', {
          type: 'button',
          className: 'btn btn-sm btn-danger',
          textContent: 'Reject',
        });
        const decide = async (action) => {
          const op = action === 'approve' ? proposalApproveOp : proposalRejectOp;
          if (!op) return;
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          showError('');
          try {
            await api.callOperation(op, { id: p.id });
            if (disposed) return;
            activeItems = mergeThreadItems(activeItems, [
              makeSystemNotice(++sysSeq, `Role proposal #${p.id} (${p.memberName}) ${action === 'approve' ? 'approved' : 'rejected'}`),
            ]);
            renderMessages();
            await refreshActiveOverview();
          } catch (err) {
            if (!disposed) {
              showError(err.message ?? String(err));
              approveBtn.disabled = false;
              rejectBtn.disabled = false;
            }
          }
        };
        approveBtn.addEventListener('click', () => decide('approve'));
        rejectBtn.addEventListener('click', () => decide('reject'));

        pGroup.appendChild(el('div', { className: 'conv-proposal-row' },
          el('div', { className: 'conv-proposal-text' },
            el('strong', { textContent: `Role proposal #${p.id} · ${p.memberName}: ` }),
            el('span', { textContent: p.preview }),
          ),
          el('div', { className: 'inline-actions' }, approveBtn, rejectBtn),
        ));
      }
      teamSummaryBody.appendChild(pGroup);
    }
  };

  const updateComposerState = () => {
    const active = getActiveThread();
    const hasRunMention = /@[\p{L}\p{N}_/-]+#[1-9]\d*/u.test(composerInput.value);
    const isSessionLocked = active?.kind === 'session' && !replyTarget && !hasRunMention;
    composerInput.disabled = !active;
    composerInput.placeholder = active?.kind === 'session'
      ? 'Reply to an agent message or type @persona#id <answer>…'
      : 'Message team… Use @Member, @persona, or @persona#id';
    sendBtn.disabled = !active || !composerInput.value.trim() || isSessionLocked;
    sessionBanner.hidden = active?.kind !== 'session';
    pausedBanner.hidden = active?.kind !== 'team' || !(activeOverview?.paused ?? active.paused);
  };

  const updateThreadHeader = () => {
    const active = getActiveThread();
    root.classList.toggle('conv-thread-open', Boolean(active));

    if (!active) {
      threadTitleEl.textContent = 'Select a thread';
      threadSubtitleEl.textContent = '';
      workingBadgeEl.hidden = true;
      pauseBtn.hidden = true;
      activityBtn.hidden = true;
      teamDetailsLink.hidden = true;
      teamSummaryDetails.hidden = true;
      updateComposerState();
      return;
    }

    threadTitleEl.textContent = active.title;
    const subParts = [];
    if (active.isCoordinator) subParts.push('Coordinator');
    if (active.kind === 'session') subParts.push(active.subtitle || 'Interactive session');
    else if (activeOverview?.status || active.subtitle) subParts.push(activeOverview?.status || active.subtitle);
    threadSubtitleEl.textContent = subParts.join(' · ');

    const workingCount = active.kind === 'team' && activeOverview
      ? activeOverview.working.count
      : active.workingCount;
    workingBadgeEl.hidden = !workingCount;
    if (workingCount) {
      workingBadgeEl.textContent = `${workingCount} working`;
      if (active.kind === 'team' && activeOverview) {
        const names = [
          ...activeOverview.working.rounds.map((r) => `${r.kind}: ${r.name}`),
          ...activeOverview.working.agents.map((a) => `agent #${a.id}: ${a.name}`),
        ];
        workingBadgeEl.title = names.join(', ');
      } else {
        workingBadgeEl.title = `${workingCount} running`;
      }
    }

    activityBtn.hidden = false;
    activityBtn.setAttribute('aria-pressed', showActivity ? 'true' : 'false');
    activityBtn.classList.toggle('btn-primary', showActivity);

    if (active.kind === 'team') {
      const paused = activeOverview ? activeOverview.paused : active.paused;
      pauseBtn.hidden = false;
      pauseBtn.textContent = paused ? 'Resume' : 'Pause';
      pauseBtn.setAttribute('aria-label', `${paused ? 'Resume' : 'Pause'} ${active.title}`);
      pauseBtn.disabled = teamActionBusy;
      teamDetailsLink.hidden = false;
      teamDetailsLink.href = `#/group/team/detail/${encodeURIComponent(active.teamId)}`;
    } else {
      pauseBtn.hidden = true;
      teamDetailsLink.hidden = true;
    }

    renderTeamSummary();
    renderWorkingBar();
    updateComposerState();
  };

  const isRunActive = (runId) => runningRuns.some((r) => Number(r.id) === Number(runId));

  const stopActiveRun = async (runId, btn) => {
    if (!runStopOp || disposed) return;
    if (btn) btn.disabled = true;
    showError('');
    try {
      await api.callOperation(runStopOp, { id: Number(runId) });
      if (disposed) return;
      runningRuns = runningRuns.filter((r) => Number(r.id) !== Number(runId));
      activeItems = mergeThreadItems(activeItems, [
        makeSystemNotice(++sysSeq, `Stopped run #${runId}`),
      ]);
      recomputeThreads();
      renderMessages();
      await refreshActiveOverview();
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  const renderWorkingBar = () => {
    clearEl(workingBar);
    const active = getActiveThread();
    if (!active || !runStopOp) {
      workingBar.hidden = true;
      return;
    }
    const threadActiveRuns = active.kind === 'team' && activeOverview
      ? [...(activeOverview.working?.rounds ?? []), ...(activeOverview.working?.agents ?? [])]
      : runningRuns.filter((r) => resolveRunThreadId(r) === active.id);
    if (!threadActiveRuns.length) {
      workingBar.hidden = true;
      return;
    }
    workingBar.hidden = false;
    const row = el('div', { className: 'inline-actions' });
    for (const run of threadActiveRuns) {
      const stopBtn = el('button', {
        type: 'button',
        className: 'btn btn-danger btn-sm',
        textContent: 'Stop',
        'aria-label': `Stop run #${run.id}`,
      });
      stopBtn.addEventListener('click', () => stopActiveRun(run.id, stopBtn));
      row.appendChild(el('span', { className: 'inline-actions' },
        el('a', {
          href: `#/run/${encodeURIComponent(String(run.id))}`,
          className: 'conv-run-link mono',
          textContent: `${run.kind} #${run.id} (${run.name})`,
        }),
        stopBtn,
      ));
    }
    workingBar.appendChild(row);
  };

  const selectReply = (item) => {
    replyTarget = item;
    replyChipLabel.textContent = `Replying to ${item.author}: ${String(item.text || '').slice(0, 100)}`;
    replyChip.hidden = false;
    updateComposerState();
    composerInput.focus();
  };

  const clearReply = () => {
    replyTarget = null;
    replyChip.hidden = true;
    replyChipLabel.textContent = '';
    updateComposerState();
  };

  const renderMessages = ({ scroll = false } = {}) => {
    const wasBottom = scroll || isNearBottom();
    clearEl(messagesHost);
    const active = getActiveThread();
    if (!active) {
      messagesHost.appendChild(el('p', { className: 'muted empty-state', textContent: 'Select a team or session thread to view messages.' }));
      return;
    }

    const visible = filterThreadItems(activeItems, { showActivity, threadKind: active.kind });
    if (!visible.length) {
      messagesHost.appendChild(el('p', {
        className: 'muted empty-state',
        textContent: showActivity ? `No messages or activity yet in ${active.title}.` : `No messages yet in ${active.title}.`,
      }));
      return;
    }

    for (const item of visible) {
      if (!isConversationItem(item) && !(active.kind === 'session' && item.category === 'agent')) {
        // Compact activity entry (round, agent event in team thread, or system notice)
        const replyBtn = item.canReply
          ? el('button', {
            type: 'button',
            className: 'btn btn-sm conv-activity-reply',
            'aria-label': `Reply to ${item.author}`,
            textContent: 'Reply',
            onClick: () => selectReply(item),
          })
          : null;
        const runLink = item.runId
          ? el('a', {
            href: `#/run/${encodeURIComponent(String(item.runId))}`,
            className: 'conv-run-link mono',
            textContent: `#${item.runId}`,
          })
          : null;
        const stopRunBtn = item.runId && runStopOp && isRunActive(item.runId)
          ? el('button', {
            type: 'button',
            className: 'btn btn-danger btn-sm',
            'aria-label': `Stop run #${item.runId}`,
            textContent: 'Stop',
            onClick: (ev) => stopActiveRun(item.runId, ev.currentTarget),
          })
          : null;
        messagesHost.appendChild(el('article', {
          className: `conv-activity conv-activity-${item.category}`,
          dataset: { key: item.key },
        },
        el('strong', { className: 'conv-activity-author', textContent: item.author }),
        runLink,
        el('span', { className: 'conv-activity-text', textContent: item.text }),
        item.at ? el('time', { className: 'conv-msg-time', dateTime: item.at, textContent: formatTime(item.at) }) : null,
        stopRunBtn,
        replyBtn));
        continue;
      }

      const isOwn = item.category === 'human';
      const metaParts = [
        item.author,
        item.kind && !['message', 'reply'].includes(item.kind) ? item.kind : null,
        item.at ? formatTime(item.at) : null,
      ].filter(Boolean);

      const actionButtons = [];
      if (item.hasYesNo) {
        for (const word of ['Yes', 'No']) {
          actionButtons.push(el('button', {
            type: 'button',
            className: word === 'Yes' ? 'btn btn-sm btn-primary' : 'btn btn-sm',
            textContent: word,
            onClick: () => submitMessage(word, item),
          }));
        }
      }
      if (item.runId && runStopOp && isRunActive(item.runId)) {
        actionButtons.push(el('button', {
          type: 'button',
          className: 'btn btn-danger btn-sm',
          'aria-label': `Stop run #${item.runId}`,
          textContent: 'Stop',
          onClick: (ev) => stopActiveRun(item.runId, ev.currentTarget),
        }));
      }
      if (item.canReply && (active.kind === 'team' || item.category === 'agent')) {
        actionButtons.push(el('button', {
          type: 'button',
          className: 'btn btn-sm conv-reply-btn',
          'aria-label': `Reply to ${item.author}`,
          textContent: 'Reply',
          onClick: () => selectReply(item),
        }));
      }

      messagesHost.appendChild(el('article', {
        className: `conv-msg ${isOwn ? 'conv-msg-in' : 'conv-msg-out'} conv-msg-${item.category}`,
        dataset: { key: item.key },
      },
      el('header', { className: 'conv-msg-meta' },
        el('span', { textContent: metaParts.join(' · ') }),
        item.runId ? el('a', {
          href: `#/run/${encodeURIComponent(String(item.runId))}`,
          className: 'conv-run-link mono',
          textContent: `run #${item.runId}`,
        }) : null,
      ),
      el('div', { className: 'conv-msg-text', textContent: item.text }),
      actionButtons.length ? el('div', { className: 'conv-msg-actions' }, ...actionButtons) : null));
    }

    if (wasBottom) scrollToBottom();
  };

  // ---- Data loading ----

  const refreshActiveOverview = async () => {
    const active = getActiveThread();
    if (!active || active.kind !== 'team' || !teamOverviewOp || disposed) return;
    try {
      const ov = await api.callOperation(teamOverviewOp, { id: active.teamId });
      if (disposed || activeThreadId !== active.id) return;
      activeOverview = ov;
      teams = teams.map((t) => (String(t.id) === String(ov.id)
        ? {
          ...t,
          goal: ov.goal,
          paused_at: ov.paused_at,
          status: ov.status,
          status_at: ov.status_at,
          ...(ov.last_message ? { last_message_id: Math.max(t.last_message_id || 0, ov.last_message.id), last_message_at: ov.last_message.at } : {}),
        }
        : t));
      recomputeThreads();
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    }
  };

  const loadActiveThread = async () => {
    const active = getActiveThread();
    const token = ++switchToken;
    activeOverview = null;
    activeItems = [];
    clearReply();
    suggestionsBox.hidden = true;
    showError('');

    if (!active) {
      showActivity = false;
      updateThreadHeader();
      renderMessages();
      return;
    }

    showActivity = getActivityPref(storage, active.id);
    updateThreadHeader();
    clearEl(messagesHost);
    messagesHost.appendChild(el('p', { className: 'muted', textContent: 'Loading conversation…' }));

    try {
      if (active.kind === 'team') {
        const teamMembers = teamMembersFor(active.teamId).filter((m) => !m.lead);
        const [ov, teamMsgs, rounds, ...memberMsgLists] = await Promise.all([
          teamOverviewOp ? api.callOperation(teamOverviewOp, { id: active.teamId }) : Promise.resolve(null),
          teamMessagesOp ? api.callOperation(teamMessagesOp, { id: active.teamId, limit: 200 }) : Promise.resolve([]),
          taskRunsOp ? api.callOperation(taskRunsOp, { team: active.teamId, limit: 100 }) : Promise.resolve([]),
          ...teamMembers.map((m) => (memberMessagesOp
            ? api.callOperation(memberMessagesOp, { id: m.id, limit: 50 }).catch(() => [])
            : Promise.resolve([]))),
        ]);
        if (disposed || token !== switchToken || activeThreadId !== active.id) return;

        activeOverview = ov;
        const normalized = [];
        for (const msg of (Array.isArray(teamMsgs) ? teamMsgs : [])) {
          normalized.push(normalizeTeamMessage(msg, { teamName: active.title, teamId: active.teamId }));
        }
        teamMembers.forEach((m, idx) => {
          const list = Array.isArray(memberMsgLists[idx]) ? memberMsgLists[idx] : [];
          for (const msg of list) {
            normalized.push(normalizeMemberMessage(msg, { memberName: m.name, memberId: m.id, teamId: active.teamId }));
          }
        });
        for (const run of (Array.isArray(rounds) ? rounds : [])) {
          runMeta.set(Number(run.id), {
            id: Number(run.id),
            kind: run.kind,
            name: run.name,
            team_id: run.team?.id ?? active.teamId,
            member_id: run.member?.id ?? null,
            notify: null,
          });
          normalized.push(normalizeRoundItem(run));
        }
        // Include agent run events belonging to this team.
        for (const ev of allEvents) {
          if (ev.team?.id && String(ev.team.id) === String(active.teamId)) {
            normalized.push(normalizeRunEvent(ev));
          }
        }
        activeItems = mergeThreadItems([], normalized);
        recomputeThreads();
        renderMessages({ scroll: true });
        markActiveRead();
      } else if (active.kind === 'session') {
        const sessionEvs = allEvents.filter((ev) => ev.notify === active.session);
        activeItems = mergeThreadItems([], sessionEvs.map(normalizeRunEvent));
        updateThreadHeader();
        renderMessages({ scroll: true });
        markActiveRead();
      }
    } catch (err) {
      if (!disposed && token === switchToken) showError(err.message ?? String(err));
    }
  };

  const selectThread = (nextId, { auto = false } = {}) => {
    let targetId = nextId;
    if (targetId && !threads.some((t) => t.id === targetId)) {
      // Allow bare team IDs (e.g. from legacy links) to resolve to team:<id>.
      const byTeam = threads.find((t) => t.kind === 'team' && String(t.teamId) === String(targetId));
      targetId = byTeam ? byTeam.id : null;
    }
    if (!targetId && auto && isDesktopViewport() && threads.length) {
      targetId = threads[0].id;
    }
    if (targetId === activeThreadId && (activeItems.length > 0 || activeOverview !== null || !targetId)) {
      renderThreadList();
      updateThreadHeader();
      return;
    }
    activeThreadId = targetId;
    renderThreadList();
    loadActiveThread();
  };

  // ---- Composer submission & mention autocomplete ----

  const submitMessage = async (rawText, explicitReply = replyTarget) => {
    const active = getActiveThread();
    const sessionRunIds = active?.kind === 'session' ? new Set(active.runIds ?? []) : null;
    const parsed = parseComposerInput({
      text: rawText,
      reply: explicitReply,
      thread: active,
      teams,
      members,
      personas,
      sessionRunIds,
      viewerName,
    });
    if (!parsed.ok) {
      showError(parsed.error);
      return;
    }

    showError('');
    sendBtn.disabled = true;
    const { action } = parsed;
    try {
      if (action.type === 'team_say') {
        if (!teamSayOp) throw new Error('team_say operation unavailable');
        const sent = await api.callOperation(teamSayOp, {
          id: action.teamId,
          text: action.text,
          author: action.author,
        });
        if (disposed) return;
        if (action.crossThread) {
          activeItems = mergeThreadItems(activeItems, [
            makeSystemNotice(++sysSeq, `Sent to ${action.teamName}`),
          ]);
        } else if (sent) {
          activeItems = mergeThreadItems(activeItems, [
            normalizeTeamMessage(sent, { teamName: action.teamName, teamId: action.teamId }),
          ]);
        }
      } else if (action.type === 'member_say') {
        if (!memberSayOp) throw new Error('member_say operation unavailable');
        const sent = await api.callOperation(memberSayOp, {
          id: action.memberId,
          text: action.text,
          author: action.author,
        });
        if (disposed) return;
        if (action.crossThread) {
          activeItems = mergeThreadItems(activeItems, [
            makeSystemNotice(++sysSeq, `Sent to @${action.memberName}`),
          ]);
        } else if (sent) {
          const item = sent.owner_kind === 'team'
            ? normalizeTeamMessage(sent, { teamName: active.title, teamId: active.teamId })
            : normalizeMemberMessage(sent, { memberName: action.memberName, memberId: action.memberId, teamId: action.teamId });
          activeItems = mergeThreadItems(activeItems, [item]);
        }
      } else if (action.type === 'agent_start') {
        if (!agentStartOp) throw new Error('agent_start operation unavailable');
        const started = await api.callOperation(agentStartOp, {
          persona: action.persona,
          task: action.task,
          ...(action.notify ? { notify: action.notify } : {}),
        });
        if (disposed) return;
        if (started?.run_id) {
          runMeta.set(Number(started.run_id), {
            id: Number(started.run_id),
            kind: 'agent',
            name: started.persona || action.persona,
            team_id: active?.kind === 'team' ? active.teamId : null,
            member_id: null,
            notify: action.notify,
          });
        }
        activeItems = mergeThreadItems(activeItems, [
          makeSystemNotice(++sysSeq, `Launched @${action.persona}${started?.run_id ? ` (#${started.run_id})` : ''}`),
        ]);
        refreshActiveOverview();
      } else if (action.type === 'run_say') {
        if (!runSayOp) throw new Error('say operation unavailable');
        const replied = await api.callOperation(runSayOp, {
          run_id: action.runId,
          message: action.message,
        });
        if (disposed) return;
        if (replied) {
          activeItems = mergeThreadItems(activeItems, [normalizeRunEvent(replied)]);
        }
      }

      if (explicitReply === replyTarget) {
        composerInput.value = '';
        suggestionsBox.hidden = true;
        clearReply();
      }
      renderMessages({ scroll: true });
      markActiveRead();
      composerInput.focus();
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    } finally {
      if (!disposed) updateComposerState();
    }
  };

  const updateAutocomplete = () => {
    const active = getActiveThread();
    if (!active) {
      suggestionsBox.hidden = true;
      return;
    }
    const threadRuns = [...runMeta.values()]
      .filter((r) => resolveRunThreadId(r) === active.id)
      .slice(-20);
    const result = mentionSuggestions({
      value: composerInput.value,
      cursorPos: composerInput.selectionStart ?? composerInput.value.length,
      threadKind: active.kind,
      members,
      teams,
      personas,
      runs: threadRuns,
    });
    clearEl(suggestionsBox);
    activeSuggestionIdx = -1;
    if (!result.active) {
      suggestionsBox.hidden = true;
      return;
    }
    result.options.forEach((opt) => {
      const btn = el('button', {
        type: 'button',
        className: 'conv-suggestion-item',
        role: 'option',
        'aria-selected': 'false',
        onClick: () => {
          const cursor = composerInput.selectionStart ?? composerInput.value.length;
          const nextValue = `${composerInput.value.slice(0, result.start)}${opt.value} ${composerInput.value.slice(cursor)}`;
          const nextCursor = result.start + opt.value.length + 1;
          composerInput.value = nextValue;
          composerInput.setSelectionRange(nextCursor, nextCursor);
          suggestionsBox.hidden = true;
          updateComposerState();
          composerInput.focus();
        },
      },
      el('span', { className: 'conv-suggestion-name', textContent: opt.value }),
      el('span', { className: 'badge badge-neutral', textContent: opt.type }));
      suggestionsBox.appendChild(btn);
    });
    suggestionsBox.hidden = false;
  };

  // ---- Event listeners ----

  backBtn.addEventListener('click', () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      navigate('#/chat');
    }
  });

  cancelReplyBtn.addEventListener('click', clearReply);

  viewerEditBtn.addEventListener('click', () => {
    viewerInput.value = viewerName;
    viewerSummaryRow.hidden = true;
    viewerForm.hidden = false;
    viewerInput.focus();
  });

  viewerForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    viewerName = setViewerName(storage, viewerInput.value);
    viewerNameDisplay.textContent = viewerName;
    viewerForm.hidden = true;
    viewerSummaryRow.hidden = false;
  });

  markAllReadBtn.addEventListener('click', () => {
    liveUnreadBump.clear();
    markAllThreadsRead(storage, threads);
    renderThreadList();
  });

  activityBtn.addEventListener('click', () => {
    if (!activeThreadId) return;
    showActivity = setActivityPref(storage, activeThreadId, !showActivity);
    updateThreadHeader();
    renderMessages({ scroll: false });
  });

  pauseBtn.addEventListener('click', async () => {
    const active = getActiveThread();
    if (!active || active.kind !== 'team' || teamActionBusy) return;
    const paused = activeOverview ? activeOverview.paused : active.paused;
    const op = paused ? teamResumeOp : teamPauseOp;
    if (!op) return;
    teamActionBusy = true;
    showError('');
    updateThreadHeader();
    try {
      const updated = await api.callOperation(op, { id: active.teamId });
      if (disposed) return;
      teams = teams.map((t) => (String(t.id) === String(updated.id) ? { ...t, paused_at: updated.paused_at } : t));
      activeItems = mergeThreadItems(activeItems, [
        makeSystemNotice(++sysSeq, `${active.title} ${paused ? 'resumed' : 'paused'} by ${viewerName}`),
      ]);
      renderMessages();
      await refreshActiveOverview();
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    } finally {
      teamActionBusy = false;
      if (!disposed) updateThreadHeader();
    }
  });

  // Create team dialog handlers
  const closeTeamDialog = () => {
    if (teamDialog.open) teamDialog.close();
    else teamDialog.removeAttribute('open');
  };

  addTeamBtn.addEventListener('click', () => {
    teamDialogError.hidden = true;
    teamDialogError.textContent = '';
    teamNameInput.value = '';
    teamGoalInput.value = '';
    teamLeadInput.value = '';
    teamRoleInput.value = '';
    if (typeof teamDialog.showModal === 'function') teamDialog.showModal();
    else teamDialog.setAttribute('open', '');
    teamNameInput.focus();
  });

  teamDialogCancel.addEventListener('click', closeTeamDialog);

  teamDialogForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!teamAddOp) return;
    const name = teamNameInput.value.trim();
    if (!name) {
      teamDialogError.textContent = 'Team name is required.';
      teamDialogError.hidden = false;
      return;
    }
    teamDialogError.hidden = true;
    teamDialogSubmit.disabled = true;
    try {
      const payload = {
        name,
        ...(teamGoalInput.value.trim() ? { goal: teamGoalInput.value.trim() } : {}),
        ...(teamLeadInput.value.trim() ? { lead: teamLeadInput.value.trim() } : {}),
        ...(teamRoleInput.value.trim() ? { lead_role: teamRoleInput.value.trim() } : {}),
      };
      const created = await api.callOperation(teamAddOp, payload);
      if (disposed) return;
      closeTeamDialog();
      teams = [...teams, created];
      if (memberListOp) {
        try { members = await api.callOperation(memberListOp, {}); } catch { /* non-fatal */ }
      }
      recomputeThreads();
      navigate(threadHash(teamThreadId(created.id)));
    } catch (err) {
      if (!disposed) {
        teamDialogError.textContent = err.message ?? String(err);
        teamDialogError.hidden = false;
      }
    } finally {
      teamDialogSubmit.disabled = false;
    }
  });

  composerForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (composerInput.value.trim()) submitMessage(composerInput.value);
  });

  composerInput.addEventListener('input', () => {
    updateComposerState();
    updateAutocomplete();
  });

  composerInput.addEventListener('keydown', (ev) => {
    if (!suggestionsBox.hidden) {
      const items = [...suggestionsBox.querySelectorAll('button')];
      if (ev.key === 'ArrowDown' && items.length) {
        ev.preventDefault();
        activeSuggestionIdx = (activeSuggestionIdx + 1) % items.length;
        items.forEach((btn, idx) => {
          btn.classList.toggle('conv-suggestion-active', idx === activeSuggestionIdx);
          btn.setAttribute('aria-selected', idx === activeSuggestionIdx ? 'true' : 'false');
        });
        return;
      }
      if (ev.key === 'ArrowUp' && items.length) {
        ev.preventDefault();
        activeSuggestionIdx = (activeSuggestionIdx - 1 + items.length) % items.length;
        items.forEach((btn, idx) => {
          btn.classList.toggle('conv-suggestion-active', idx === activeSuggestionIdx);
          btn.setAttribute('aria-selected', idx === activeSuggestionIdx ? 'true' : 'false');
        });
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        suggestionsBox.hidden = true;
        return;
      }
      if ((ev.key === 'Enter' || ev.key === 'Tab') && activeSuggestionIdx >= 0 && items[activeSuggestionIdx]) {
        ev.preventDefault();
        items[activeSuggestionIdx].click();
        return;
      }
    }

    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!sendBtn.disabled && composerInput.value.trim()) {
        submitMessage(composerInput.value);
      }
    }
  });

  // ---- Live SSE subscriptions ----

  const handleRunMessageSse = async (event) => {
    const runId = Number(event.owner_id);
    if (!Number.isSafeInteger(runId)) return;
    let meta = runMeta.get(runId);
    if (!meta && runShowOp) {
      try {
        const fetched = await api.callOperation(runShowOp, { run_id: runId });
        if (disposed) return;
        meta = {
          id: runId,
          kind: fetched.kind,
          name: fetched.name,
          team_id: fetched.team_id ?? null,
          member_id: fetched.member_id ?? null,
          notify: fetched.notify ?? null,
        };
        runMeta.set(runId, meta);
      } catch {
        return;
      }
    }
    if (!meta) return;

    const targetThreadId = resolveRunThreadId(meta);
    const parsedTarget = parseThreadId(targetThreadId);
    const enrichedEvent = {
      id: event.id,
      run_id: runId,
      run_name: meta.name,
      at: event.at,
      direction: event.direction,
      kind: event.kind,
      message: event.text,
      origin: event.origin,
      notify: meta.notify,
      team: parsedTarget?.kind === 'team' ? { id: parsedTarget.teamId } : null,
    };

    allEvents = [...allEvents.filter((e) => e.id !== event.id), enrichedEvent];
    recomputeThreads();

    if (targetThreadId && targetThreadId === activeThreadId) {
      activeItems = mergeThreadItems(activeItems, [normalizeRunEvent(enrichedEvent)]);
      renderMessages();
      if (parsedTarget?.kind === 'session') markActiveRead();
    } else if (parsedTarget?.kind === 'session') {
      liveUnreadBump.set(targetThreadId, (liveUnreadBump.get(targetThreadId) || 0) + 1);
      renderThreadList();
    }
  };

  const unsubMessage = stream.subscribe('message', (event) => {
    if (disposed || !event) return;
    if (event.kind === 'wake') return;

    if (event.owner_kind === 'team') {
      const targetId = teamThreadId(event.owner_id);
      const team = teams.find((t) => String(t.id) === String(event.owner_id));
      teams = teams.map((t) => (String(t.id) === String(event.owner_id)
        ? {
          ...t,
          last_message_id: Math.max(t.last_message_id || 0, Number(event.id) || 0),
          last_message_at: event.at || t.last_message_at,
        }
        : t));
      const item = normalizeTeamMessage(event, { teamName: team?.name ?? 'Team', teamId: event.owner_id });
      if (targetId === activeThreadId) {
        activeItems = mergeThreadItems(activeItems, [item]);
        renderMessages();
        markActiveRead();
        if (event.kind === 'question' || event.direction === 'in') refreshActiveOverview();
      } else if (isConversationItem(item)) {
        liveUnreadBump.set(targetId, (liveUnreadBump.get(targetId) || 0) + 1);
      }
      recomputeThreads();
      return;
    }

    if (event.owner_kind === 'member') {
      const member = members.find((m) => String(m.id) === String(event.owner_id));
      if (!member?.team_id) return;
      const targetId = teamThreadId(member.team_id);
      const item = normalizeMemberMessage(event, {
        memberName: member.name,
        memberId: member.id,
        teamId: member.team_id,
      });
      if (targetId === activeThreadId) {
        activeItems = mergeThreadItems(activeItems, [item]);
        renderMessages();
        markActiveRead();
      } else if (isConversationItem(item)) {
        liveUnreadBump.set(targetId, (liveUnreadBump.get(targetId) || 0) + 1);
        renderThreadList();
      }
      return;
    }

    if (event.owner_kind === 'run') {
      handleRunMessageSse(event);
    }
  });

  const unsubRun = stream.subscribe('run', (ev) => {
    if (disposed || !ev) return;
    const id = Number(ev.id);
    const meta = {
      id,
      kind: ev.kind,
      name: ev.name,
      team_id: ev.team_id ?? null,
      member_id: ev.member_id ?? null,
      task_id: ev.task_id ?? null,
      notify: ev.notify ?? null,
    };
    runMeta.set(id, meta);

    if (ev.phase === 'started') {
      runningRuns = [...runningRuns.filter((r) => Number(r.id) !== id), { ...meta, status: 'running', started_at: ev.started_at }];
    } else if (ev.phase === 'finished') {
      runningRuns = runningRuns.filter((r) => Number(r.id) !== id);
    }

    const targetThreadId = resolveRunThreadId(meta);
    const active = getActiveThread();
    if (active?.kind === 'team' && targetThreadId === active.id) {
      if (ev.kind !== 'agent') {
        activeItems = mergeThreadItems(activeItems, [normalizeRoundItem({
          ...ev,
          team: { id: active.teamId, name: active.title },
        })]);
        renderMessages();
      }
      refreshActiveOverview();
    }
    recomputeThreads();
  });

  // ---- Bootstrap ----

  const init = async () => {
    try {
      const [listedTeams, listedMembers, listedPersonas, listedEvents, statusData, recentRuns] = await Promise.all([
        teamListOp ? api.callOperation(teamListOp, {}) : Promise.resolve([]),
        memberListOp ? api.callOperation(memberListOp, {}) : Promise.resolve([]),
        personasListOp ? api.callOperation(personasListOp, {}) : Promise.resolve([]),
        eventsOp ? api.callOperation(eventsOp, { limit: 500 }) : Promise.resolve([]),
        statusOp ? api.callOperation(statusOp, {}).catch(() => null) : Promise.resolve(null),
        runsListOp ? api.callOperation(runsListOp, { limit: 100 }).catch(() => []) : Promise.resolve([]),
      ]);
      if (disposed) return;
      teams = Array.isArray(listedTeams) ? listedTeams : [];
      members = Array.isArray(listedMembers) ? listedMembers : [];
      personas = Array.isArray(listedPersonas) ? listedPersonas : [];
      allEvents = Array.isArray(listedEvents) ? listedEvents : [];
      runningRuns = Array.isArray(statusData?.running_rounds) ? statusData.running_rounds : [];

      for (const r of (Array.isArray(recentRuns) ? recentRuns : [])) {
        runMeta.set(Number(r.id), {
          id: Number(r.id),
          kind: r.kind,
          name: r.name,
          team_id: r.team_id ?? null,
          member_id: r.member_id ?? null,
          task_id: r.task_id ?? null,
          notify: r.notify ?? null,
        });
      }
      for (const ev of allEvents) {
        if (!runMeta.has(Number(ev.run_id))) {
          runMeta.set(Number(ev.run_id), {
            id: Number(ev.run_id),
            kind: 'agent',
            name: ev.run_name || 'agent',
            team_id: ev.team?.id ?? null,
            member_id: null,
            notify: ev.notify ?? null,
          });
        }
      }

      recomputeThreads();
      selectThread(activeThreadId, { auto: true });
    } catch (err) {
      if (!disposed) showError(err.message ?? String(err));
    }
  };

  init();

  return {
    element: root,
    fullBleed: true,
    onRouteChange: (nextThreadId) => {
      selectThread(nextThreadId, { auto: !nextThreadId });
    },
    cleanup: () => {
      disposed = true;
      unsubMessage();
      unsubRun();
    },
  };
}
