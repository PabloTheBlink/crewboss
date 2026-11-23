// foreman web UI. Plain ES module, no build. Data is inserted with textContent only.

const main = document.getElementById('main');
const dialog = document.getElementById('dialog');
const dialogBody = document.getElementById('dialog-body');
const statusBox = document.getElementById('status');

const VIEWS = { tasks: renderTasks, routines: renderRoutines, runs: renderRuns, reports: renderReports, memory: renderMemory };
const STATUS_LABELS = { open: 'Open', in_progress: 'In progress', done: 'Done' };
let uid = 0;

class Unauthorized extends Error {}

/** Create an element: el('button', {class: 'x', onclick: fn, text: 'Hi'}, child...). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** A labelled form field. */
function field(labelText, control, { grow = false } = {}) {
  const id = control.id || `f${(uid += 1)}`;
  control.id = id;
  return el('div', { class: grow ? 'field grow' : 'field' }, el('label', { for: id, text: labelText }), control);
}

function options(values, selected, labels = {}) {
  return values.map((v) => el('option', { value: v, selected: v === selected, text: labels[v] ?? v }));
}

function badge(value) {
  return el('span', { class: `badge ${value}`, text: STATUS_LABELS[value] ?? value });
}

function toast(message, { error = false } = {}) {
  statusBox.textContent = message;
  statusBox.className = `toast visible${error ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { statusBox.className = 'toast'; }, 4000);
}

async function api(method, path, body) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(`/api${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Unauthorized();
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function page(title, ...content) {
  main.replaceChildren(el('h1', { text: title }), ...content);
}

function showError(err) {
  if (err instanceof Unauthorized) {
    main.replaceChildren(el('div', { class: 'notice' },
      el('h1', { text: 'Not signed in' }),
      el('p', { text: 'Open the link printed by "foreman serve" in your terminal. It contains the access token.' })));
    return;
  }
  toast(err.message, { error: true });
}

function openDialog(title, ...content) {
  dialogBody.replaceChildren(
    el('div', { class: 'dialog-head' },
      el('h2', { id: 'dialog-title', text: title }),
      el('button', { type: 'button', onclick: () => dialog.close(), text: 'Close' })),
    ...content,
  );
  if (!dialog.open) dialog.showModal();
}

// Tasks

async function renderTasks() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const project = params.get('project') ?? '';
  const tasks = await api('GET', `/tasks?status=all${project ? `&project=${encodeURIComponent(project)}` : ''}`);

  const filter = el('input', { type: 'search', value: project, placeholder: 'All projects' });
  const filterForm = el('form', { class: 'toolbar', onsubmit: (e) => {
    e.preventDefault();
    location.hash = filter.value.trim() ? `#tasks?project=${encodeURIComponent(filter.value.trim())}` : '#tasks';
  } }, field('Project', filter, { grow: true }), el('button', { type: 'submit', text: 'Filter' }));

  const board = el('div', { class: 'board' }, Object.keys(STATUS_LABELS).map((status) => {
    const items = tasks.filter((t) => t.status === status);
    return el('section', { class: 'column', 'aria-labelledby': `col-${status}` },
      el('h2', { id: `col-${status}` }, STATUS_LABELS[status], el('span', { class: 'muted', text: String(items.length) })),
      items.length
        ? el('ul', { class: 'cards' }, items.map((task) => el('li', {}, taskCard(task))))
        : el('p', { class: 'muted', text: 'No tasks.' }));
  }));

  page('Tasks', newTaskPanel(project), filterForm, board);
}

function taskCard(task) {
  return el('button', { type: 'button', class: 'card', onclick: () => showTask(task.id) },
    el('span', { class: 'title', text: task.title }),
    el('span', { class: 'meta' },
      el('span', { text: task.project }),
      task.priority ? badge(task.priority) : null,
      el('span', { text: task.assignee || 'unassigned' })));
}

function newTaskPanel(project) {
  const inputs = {
    project: el('input', { required: true, value: project, autocomplete: 'off' }),
    title: el('input', { required: true, autocomplete: 'off' }),
    priority: el('select', {}, options(['high', 'medium', 'low'], 'medium')),
    assignee: el('input', { autocomplete: 'off' }),
    notes: el('textarea'),
  };
  const form = el('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    try {
      const { id } = await api('POST', '/tasks', {
        project: inputs.project.value, title: inputs.title.value, priority: inputs.priority.value,
        assignee: inputs.assignee.value, notes: inputs.notes.value,
      });
      toast(`Task ${id} created`);
      await renderTasks();
    } catch (err) { showError(err); }
  } },
  el('div', { class: 'row' }, field('Project', inputs.project), field('Title', inputs.title)),
  el('div', { class: 'row' }, field('Priority', inputs.priority), field('Assignee', inputs.assignee)),
  field('Notes', inputs.notes),
  el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary', text: 'Create task' })));
  return el('details', { class: 'panel' }, el('summary', { text: 'New task' }), form);
}

async function showTask(id) {
  try {
    const task = await api('GET', `/tasks/${encodeURIComponent(id)}`);
    const inputs = {
      title: el('input', { required: true, value: task.title }),
      status: el('select', {}, options(Object.keys(STATUS_LABELS), task.status, STATUS_LABELS)),
      priority: el('select', {}, options(['high', 'medium', 'low'], task.priority)),
      assignee: el('input', { value: task.assignee }),
      notes: el('textarea', { text: task.notes }),
    };
    const edit = el('form', { class: 'form', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('PATCH', `/tasks/${encodeURIComponent(id)}`, Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])));
        toast('Task saved');
        dialog.close();
        await renderTasks();
      } catch (err) { showError(err); }
    } },
    field('Title', inputs.title),
    el('div', { class: 'row' }, field('Status', inputs.status), field('Priority', inputs.priority), field('Assignee', inputs.assignee)),
    field('Notes', inputs.notes),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary', text: 'Save' })));

    const comment = el('textarea', { required: true });
    const commentForm = el('form', { class: 'form', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('POST', `/tasks/${encodeURIComponent(id)}/comments`, { body: comment.value });
        toast('Comment added');
        await showTask(id);
      } catch (err) { showError(err); }
    } }, field('New comment', comment), el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Comment' })));

    const comments = task.comments ?? [];
    openDialog(`${task.id} · ${task.title}`,
      el('p', { class: 'meta' }, el('span', { text: `Project ${task.project}` }), el('span', { text: `Created ${formatTime(task.created_at)}` })),
      edit,
      el('h3', { text: 'Comments' }),
      comments.length
        ? el('ul', { class: 'comments' }, comments.map((c) => el('li', {},
          el('div', { class: 'meta' }, el('strong', { text: c.author || 'anonymous' }), el('span', { text: formatTime(c.created_at) })),
          el('p', { text: c.body }))))
        : el('p', { class: 'muted', text: 'No comments yet.' }),
      commentForm);
  } catch (err) { showError(err); }
}

// Routines

async function renderRoutines() {
  const routines = await api('GET', '/routines');
  if (!routines.length) {
    page('Routines', el('p', { class: 'muted', text: 'No routines in the configuration.' }));
    return;
  }
  page('Routines', el('ul', { class: 'list' }, routines.map((r) => {
    const button = el('button', { type: 'button', class: 'primary', disabled: r.running, text: r.running ? 'Running…' : 'Run now' });
    button.addEventListener('click', async () => {
      button.disabled = true;
      button.textContent = 'Starting…';
      try {
        await api('POST', `/routines/${encodeURIComponent(r.name)}/run`);
        toast(`${r.name} started`);
        setTimeout(() => { if (location.hash.startsWith('#routines')) renderRoutines().catch(showError); }, 1500);
      } catch (err) {
        showError(err);
        button.disabled = false;
        button.textContent = 'Run now';
      }
    });
    const last = r.last;
    return el('li', { class: 'item' },
      el('div', { class: 'head' }, el('h2', { text: r.name }), button),
      el('div', { class: 'meta' },
        el('span', { text: r.enabled ? 'enabled' : 'disabled' }),
        el('span', { text: r.schedule }),
        el('span', { text: r.choice }),
        el('span', { text: `${r.mode} mode` }),
        el('span', { text: `project ${r.project}` })),
      last
        ? el('div', { class: 'meta' }, el('span', { text: 'Last run:' }), badge(last.status), el('span', { text: formatTime(last.started_at) }),
          el('span', { text: formatDuration(last.duration_ms) }), last.summary ? el('span', { text: last.summary }) : null)
        : el('p', { class: 'muted', text: 'Never run.' }));
  })));
}

// Runs

async function renderRuns() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const kind = params.get('kind') ?? '';
  const runs = await api('GET', `/runs?limit=100${kind ? `&kind=${kind}` : ''}`);
  const select = el('select', { onchange: () => { location.hash = select.value ? `#runs?kind=${select.value}` : '#runs'; } },
    options(['', 'agent', 'routine'], kind, { '': 'All', agent: 'Agents', routine: 'Routines' }));
  page('Runs', el('div', { class: 'toolbar' }, field('Kind', select)),
    runs.length
      ? el('ul', { class: 'list' }, runs.map((run) => el('li', { class: 'item' },
        el('div', { class: 'head' }, el('h2', { text: `${run.kind} · ${run.name}` }), badge(run.status)),
        el('div', { class: 'meta' },
          el('span', { text: formatTime(run.started_at) }),
          el('span', { text: formatDuration(run.duration_ms) }),
          run.tool ? el('span', { text: `${run.tool}:${run.model}` }) : null,
          run.exit_code !== null ? el('span', { text: `exit ${run.exit_code}` }) : null,
          run.dry_run ? el('span', { text: 'dry run' }) : null),
        run.summary ? el('p', { text: run.summary }) : null,
        run.log_dir ? el('p', { class: 'muted', text: run.log_dir }) : null)))
      : el('p', { class: 'muted', text: 'No runs yet.' }));
}

// Reports

async function renderReports() {
  const reports = await api('GET', '/reports?limit=100');
  page('Reports', reports.length
    ? el('ul', { class: 'list' }, reports.map((report) => el('li', {},
      el('button', { type: 'button', class: 'card', onclick: () => showReport(report.id) },
        el('span', { class: 'title', text: report.title }),
        el('span', { class: 'meta' }, badge(report.status),
          report.tasks_total ? el('span', { class: report.tasks_done === report.tasks_total ? 'badge done' : 'badge open', text: `${report.tasks_done}/${report.tasks_total} tasks done` }) : null,
          el('span', { text: report.summary }))))))
    : el('p', { class: 'muted', text: 'No reports yet.' }));
}

async function showReport(id) {
  try {
    const report = await api('GET', `/reports/${id}`);
    openDialog(report.title,
      el('p', { class: 'meta' }, badge(report.status), el('span', { text: `project ${report.project}` }), el('span', { text: formatTime(report.created_at) })),
      el('p', { text: report.summary }),
      el('h3', { text: `Findings (${report.findings.length})` }),
      report.findings.length
        ? el('ul', { class: 'list' }, report.findings.map((f) => el('li', { class: 'item' },
          el('div', { class: 'head' }, el('strong', { text: f.title }), badge(f.severity)),
          el('p', {}, el('strong', { text: 'Evidence: ' }), f.evidence),
          el('p', {}, el('strong', { text: 'Proposal: ' }), f.proposal),
          f.task_id
            ? el('p', { class: 'meta' }, el('span', { text: `Task ${f.task_id}` }), f.task_status ? badge(f.task_status) : el('span', { text: 'status unknown' }))
            : null)))
        : el('p', { class: 'muted', text: 'No findings.' }),
      report.body ? el('details', {}, el('summary', { text: 'Full report' }), el('pre', { class: 'body', text: report.body })) : null);
  } catch (err) { showError(err); }
}

// Memory

async function renderMemory() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const q = params.get('q') ?? '';
  const scope = params.get('scope') ?? '';
  const query = new URLSearchParams({ limit: '200' });
  if (q) query.set('q', q);
  if (scope) query.set('scope', scope);
  const notes = await api('GET', `/memory?${query}`);

  const search = el('input', { type: 'search', value: q });
  const scopeFilter = el('input', { value: scope, placeholder: 'any', autocomplete: 'off' });
  const searchForm = el('form', { class: 'toolbar', role: 'search', onsubmit: (e) => {
    e.preventDefault();
    const next = new URLSearchParams();
    if (search.value.trim()) next.set('q', search.value.trim());
    if (scopeFilter.value.trim()) next.set('scope', scopeFilter.value.trim());
    location.hash = `#memory${next.toString() ? `?${next}` : ''}`;
  } }, field('Search', search, { grow: true }), field('Scope', scopeFilter), el('button', { type: 'submit', text: 'Search' }));

  const newScope = el('input', { value: scope || 'global', required: true, autocomplete: 'off' });
  const newText = el('textarea', { required: true });
  const addForm = el('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/memory', { scope: newScope.value.trim(), text: newText.value });
      toast('Note added');
      await renderMemory();
    } catch (err) { showError(err); }
  } },
  field('Scope (global, persona:<name>, project:<id>, routine:<name>)', newScope),
  field('Text', newText),
  el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary', text: 'Add note' })));

  page('Memory',
    el('details', { class: 'panel' }, el('summary', { text: 'New note' }), addForm),
    searchForm,
    notes.length
      ? el('ul', { class: 'list' }, notes.map((note) => el('li', { class: 'item' },
        el('div', { class: 'head' },
          el('span', { class: 'badge', text: note.scope }),
          el('button', { type: 'button', class: 'danger', 'aria-label': `Delete note ${note.id}`, text: 'Delete', onclick: async () => {
            if (!window.confirm('Delete this note?')) return;
            try {
              await api('DELETE', `/memory/${note.id}`);
              toast('Note deleted');
              await renderMemory();
            } catch (err) { showError(err); }
          } })),
        el('p', { text: note.text }),
        el('div', { class: 'meta' }, el('span', { text: note.author || 'anonymous' }), el('span', { text: formatTime(note.created_at) })))))
      : el('p', { class: 'muted', text: q ? 'No notes match.' : 'No notes yet.' }));
}

// Router

async function route() {
  const name = (location.hash.slice(1).split('?')[0]) || 'tasks';
  const view = VIEWS[name] ?? renderTasks;
  for (const link of document.querySelectorAll('.top nav a')) {
    if (link.getAttribute('href') === `#${name}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  try {
    await view();
    document.title = `${name[0].toUpperCase()}${name.slice(1)} · foreman`;
    main.focus({ preventScroll: true });
  } catch (err) {
    showError(err);
  }
}

window.addEventListener('hashchange', route);
route();
