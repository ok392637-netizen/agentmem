// Local workbench controller; loaded by index.html, uses i18n pure helpers and same-origin /api routes.
// Launch token and unsaved drafts stay strictly in memory; all untrusted content renders via textContent.
import { en, t as translate, resolveLanguage, normalizeLanguage, LANGUAGE_KEY, relativeTime, formatDate, historyText } from './i18n.js';

const THEME_KEY = 'agentmem.theme';
const KNOWN_AGENTS = ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'opencode'];
const KNOWN_TYPES = ['pitfall', 'solution', 'decision', 'progress', 'fact', 'preference', 'handoff', 'note'];

let language = 'en';
try { language = resolveLanguage(localStorage); } catch { /* Storage may be blocked by browser policy. */ }

let theme = 'auto';
try {
  const savedTheme = localStorage.getItem(THEME_KEY);
  if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'auto') theme = savedTheme;
} catch { /* Storage may be blocked by browser policy. */ }

const t = (key, params) => translate(key, params, language);
const typeNames = () => Object.fromEntries(['pitfall', 'solution', 'decision', 'progress', 'fact', 'preference'].map((type) => [type, t('type.' + type)]));
const pageName = (page) => t('nav.' + page);

const launchToken = new URLSearchParams(location.hash.slice(1)).get('t');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);

const byId = (id) => document.getElementById(id);
const state = {
  page: 'memories',
  q: '',
  type: '',
  agent: '',
  pageNum: 1,
  repo: '',
  historyPath: '',
  selectedId: '',
  mode: '',
  flash: null,
  cache: {},
  busy: false,
  generation: 0,
  drafts: new Map(),
  views: new Map(),
};
let searchTimer;
const listScrollTops = new Map();
let revealSelected = false;

function applyTheme() {
  if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
  else document.documentElement.removeAttribute('data-theme');
  const modeLabel = t('theme.' + theme);
  const label = byId('theme-label');
  if (label) label.textContent = modeLabel;
  const toggle = byId('theme-toggle');
  if (toggle) {
    toggle.setAttribute('data-mode', theme);
    toggle.setAttribute('aria-label', t('theme.aria', { mode: modeLabel }));
  }
}

function cycleTheme() {
  theme = theme === 'auto' ? 'dark' : theme === 'dark' ? 'light' : 'auto';
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* Ignore storage errors. */ }
  applyTheme();
}

function draftKey(page, mode, id) { return JSON.stringify([page, mode, text(id)]); }
function formDraft(mode, item, values) {
  const id = text(item?.id), key = draftKey(state.page, mode, id);
  if (!state.drafts.has(key)) state.drafts.set(key, { key, page: state.page, mode, id, item, values });
  return state.drafts.get(key);
}
function discardDraft(draft) {
  if (state.drafts.get(draft.key) !== draft) return;
  state.drafts.delete(draft.key);
  const view = state.page === draft.page ? state : state.views.get(draft.page);
  if (view?.mode === draft.mode && (draft.mode === 'add' || view.selectedId === draft.id)) view.mode = '';
}
function lockDraft(host, draft) {
  for (const input of host.querySelectorAll('input, textarea, select, button')) input.disabled = !!draft.submitting;
}
async function submitDraft(draft, path, body, after) {
  if (state.busy || draft.submitting) return;
  draft.submitting = true;
  try { repaint(); await perform(path, body, after); }
  finally { draft.submitting = false; repaint(); }
}

function setWorkspaceLayout(layout) {
  const ws = byId('workspace');
  if (ws) ws.setAttribute('data-layout', layout);
  const ctrl = byId('controls');
  if (ctrl) ctrl.setAttribute('data-layout', layout);
}

function renderLoading() {
  if (state.mode === 'add' || state.drafts.has(draftKey(state.page, state.mode, state.selectedId))) {
    ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending })[state.page](state.cache[state.page] || { items: [] });
  } else {
    setWorkspaceLayout(state.page === 'presence' || state.page === 'history' ? 'single' : 'split');
    const ws = clear(byId('workspace'));
    ws.append(skeleton());
    if (state.page !== 'presence' && state.page !== 'history') ws.append(skeletonDetail());
  }
}

function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined && content !== null) node.textContent = String(content);
  return node;
}
function put(parent, ...children) { for (const child of children) if (child) parent.append(child); return parent; }
function clear(node) { node.replaceChildren(); return node; }
function button(label, action, className = 'button') {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function span(content, className = '') { return el('span', className, content); }

function field(label, value, change, opts = {}) {
  const wrap = el('label', `field ${opts.className || ''}`);
  put(wrap, span(label, opts.hideLabel ? 'sr-only' : 'field-label'));
  const input = el(opts.multiline ? 'textarea' : 'input');
  if (!opts.multiline) input.type = opts.type || 'text';
  input.value = value == null ? '' : String(value);
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.required) input.required = true;
  if (opts.maxLength) input.maxLength = opts.maxLength;
  input.addEventListener(opts.event || 'input', () => change(input.value));
  put(wrap, input);
  return { wrap, input };
}

function select(label, choices, selectedValue, change, opts = {}) {
  const wrap = el('label', `field inline ${opts.className || ''}`);
  put(wrap, span(label, opts.hideLabel ? 'sr-only' : 'field-label'));
  const input = el('select');
  for (const [value, labelText] of choices) {
    const option = el('option', '', labelText);
    option.value = value;
    option.selected = value === selectedValue;
    input.append(option);
  }
  input.addEventListener('change', () => change(input.value));
  put(wrap, input);
  return wrap;
}

function text(value) { return value == null ? '' : String(value); }
function pathTail(value) { return text(value).split(/[\\/]/).filter(Boolean).at(-1) || ''; }
function relative(value) { return relativeTime(value, language); }

function agentKey(agent) {
  const lower = text(agent).toLowerCase();
  return KNOWN_AGENTS.includes(lower) ? lower : 'other';
}
function typeKey(type) {
  const lower = text(type).toLowerCase();
  return KNOWN_TYPES.includes(lower) ? lower : 'note';
}

function typeBadge(type) {
  const key = typeKey(type);
  const label = Object.hasOwn(en, 'type.' + type) ? t('type.' + type) : type || t('nav.memories');
  return span(label, `badge badge-${key}`);
}

function agentNode(agent) {
  const name = text(agent) || t('common.unknown');
  const box = el('span', 'agent');
  put(box, el('span', `agent-dot ${agentKey(name)}`), span(name, 'agent-name'));
  return box;
}

function metadata(entries) {
  const dl = el('dl', 'metadata');
  for (const [key, value, mono] of entries) {
    put(dl, el('dt', '', key), el('dd', mono ? 'mono' : '', value));
  }
  return dl;
}

function skeleton() {
  const box = el('div', 'list-panel skeleton');
  box.setAttribute('role', 'status');
  box.setAttribute('aria-label', t('common.loading'));
  for (let i = 0; i < 8; i++) box.append(el('span', 'skeleton-line'));
  return box;
}
function skeletonDetail() {
  const box = el('aside', 'detail-panel skeleton');
  box.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 5; i++) box.append(el('span', 'skeleton-line'));
  return box;
}

function message(title, body, retry, className = 'empty-box') {
  const box = el('div', className);
  put(box, el('strong', '', title), el('p', '', body));
  if (retry) box.append(button(t('common.retry'), retry));
  return box;
}

function showError(where, error, retry) {
  setWorkspaceLayout('single');
  clear(byId('workspace')).append(message(t('error.load', { page: pageName(where) }), errorText(error), retry, 'error-box wide-panel'));
}

function errorText(error) {
  if (error.code && Object.hasOwn(en, 'error.' + error.code)) {
    const params = { ...error.params };
    if (params.field) params.name = t('field.' + params.field);
    return t('error.' + error.code, params);
  }
  if (error.key) return t(error.key);
  return error.serverMessage || error.message || String(error);
}

function setFlash(key, undo, params = {}) {
  state.flash = { key, params, undo };
  renderFlash();
}

function renderFlash() {
  const host = clear(byId('flash'));
  host.hidden = !state.flash;
  if (!state.flash) return;
  const { key, params, undo } = state.flash;
  put(host, span(t(key, params.error ? { message: errorText(params.error) } : params), 'flash-text'));
  const actions = el('div', 'flash-actions');
  if (undo) actions.append(button(t('common.undo'), async () => { await perform(undo.path, undo.body, undo.after); }, 'button flash-undo'));
  actions.append(button(t('common.dismiss'), () => { state.flash = null; host.hidden = true; }, 'button flash-dismiss'));
  host.append(actions);
}

async function api(path, body) {
  if (!launchToken) throw Object.assign(new Error(), { key: 'auth.requestMissing' });
  const headers = { 'X-Agentmem-Token': launchToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw Object.assign(new Error(), { key: 'error.network' });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(t('error.http', { status: response.status })), {
      code: data.code,
      params: data.params,
      serverMessage: data.error,
    });
  }
  return data;
}

async function perform(path, body, after) {
  if (state.busy) return;
  state.busy = true;
  try {
    const result = await api(path, body);
    await refresh();
    if (after) after(result);
    const render = { memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory }[state.page];
    if (state.cache[state.page]) render(state.cache[state.page]);
  } catch (error) {
    setFlash('error.operation', null, { error });
  } finally {
    state.busy = false;
  }
}

function changePage(page) {
  clearTimeout(searchTimer);
  state.views.set(state.page, { selectedId: state.selectedId, mode: state.mode });
  state.page = page;
  const view = state.views.get(page);
  state.selectedId = view?.selectedId || '';
  state.mode = view?.mode || '';
  for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) {
    if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  refresh();
}

function renderChrome() {
  byId('page-title').textContent = pageName(state.page);
  const host = clear(byId('toolbar-actions'));
  byId('page-subtitle').textContent = t('subtitle.' + state.page);
  if (state.page === 'memories') {
    host.append(button(t('memory.add'), () => {
      state.selectedId = '';
      state.mode = 'add';
      renderMemories(state.cache.memories || { items: [] });
    }, 'button-primary add-cta'));
  }
}

async function refresh() {
  const generation = ++state.generation;
  state.loading = true;
  state.loadError = null;
  renderChrome();
  if (state.page !== 'memories' || !byId('memory-query')) clear(byId('controls'));
  renderLoading();
  if (!launchToken) {
    byId('auth-warning').hidden = false;
    byId('auth-warning').textContent = t('auth.missing');
    state.loading = false;
    clear(byId('workspace'));
    return;
  }
  byId('auth-warning').hidden = true;
  const page = state.page;
  let path = { memories: '/api/memories', handoffs: '/api/handoffs', pending: '/api/pending', presence: '/api/presence', history: '/api/history' }[page];
  const params = new URLSearchParams();
  if (page === 'memories') {
    if (state.q) params.set('q', state.q);
    if (state.type) params.set('type', state.type);
    if (state.agent) params.set('agent', state.agent);
    params.set('page', String(state.pageNum));
  }
  if (page === 'handoffs' && state.repo) params.set('repo', state.repo);
  if (page === 'history' && state.historyPath) params.set('path', state.historyPath);
  if (page === 'history' && !state.historyPath) {
    state.loading = false;
    state.cache.history = { items: [] };
    renderHistory(state.cache.history);
    return;
  }
  if (params.size) path += `?${params}`;
  try {
    const data = await api(path);
    if (generation !== state.generation) return;
    if (page === 'memories' && Number.isSafeInteger(data.page) && data.page > 0) state.pageNum = data.page;
    state.loading = false;
    state.cache[page] = data;
    clear(byId('workspace'));
    ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory })[page](data);
    if (page !== 'presence') updatePresence();
    if (page !== 'pending') updatePendingCount();
  } catch (error) {
    if (generation === state.generation) {
      state.loading = false;
      state.loadError = error;
      showError(page, error, refresh);
    }
  }
}

async function updatePresence() {
  try {
    const data = await api('/api/presence');
    state.cache.presence = data;
    byId('presence-count').textContent = String((data.items || []).length);
    renderCollision(data);
  } catch { /* Auxiliary presence refresh never overwrites current page. */ }
}

async function updatePendingCount() {
  try {
    const data = await api('/api/pending');
    byId('pending-count').textContent = String((data.items || []).length);
  } catch { /* Auxiliary badge count failure is non-fatal. */ }
}

function renderCollision(data) {
  const host = clear(byId('collision'));
  const collisions = data.collisions || [];
  host.hidden = !collisions.length || state.page !== 'memories';
  if (host.hidden) return;
  const summary = collisions.map((c) => t('collision.agents', { agents: (c.agents || []).join(t('collision.join')), repo: pathTail(c.cwd) })).join(t('collision.separator'));
  put(host, el('span', 'collision-dot'), span(t('collision.warning', { summary }), 'collision-copy'), button(t('collision.view'), () => changePage('presence')));
}

function selected(items) {
  return items.find((item) => text(item.id) === state.selectedId)
    || state.drafts.get(draftKey(state.page, state.mode, state.selectedId))?.item
    || items[0]
    || null;
}

function bindListScroll(scroll, pageKey, activeRow) {
  if (typeof scroll.addEventListener === 'function') {
    scroll.addEventListener('scroll', () => { listScrollTops.set(pageKey, scroll.scrollTop || 0); });
  }
  const saved = listScrollTops.get(pageKey);
  if (typeof saved === 'number' && saved > 0) scroll.scrollTop = saved;
  if (revealSelected && activeRow && typeof activeRow.scrollIntoView === 'function') {
    revealSelected = false;
    activeRow.scrollIntoView({ block: 'nearest' });
  }
}

function orderedPendingItems(items) {
  const list = items || [];
  return [...list.filter((item) => item.kind === 'experience'), ...list.filter((item) => item.kind === 'handoff')];
}

function snippetOf(value) {
  const clean = text(value).replace(/\s+/g, ' ').trim();
  return clean.length > 120 ? clean.slice(0, 119) + '\u2026' : clean;
}

function memoryRow(item, active, onClick, previewText = '') {
  const row = button('', onClick, 'list-row');
  row.setAttribute('aria-current', active ? 'true' : 'false');
  const main = el('span', 'row-main');
  const head = el('span', 'row-head');
  const titleText = item.title || item.text?.slice(0, 60) || t('common.untitled');
  put(head, typeBadge(item.type), span(relative(item.ts), 'row-time mono'));
  const preview = previewText || (item.title && item.text ? snippetOf(item.text) : '');
  const meta = el('span', 'row-meta');
  const repoTail = pathTail(item.cwd || item.repo);
  put(meta, agentNode(item.agent), repoTail ? span(repoTail, 'row-repo mono') : null, item.muted ? span(t('memory.mutedBadge'), 'badge badge-muted') : null);
  put(main, head, span(titleText, 'row-title'), preview ? span(preview, 'row-preview') : null, meta);
  put(row, main);
  return row;
}

function renderMemoryControls(data) {
  const items = data.items || [];
  const controls = clear(byId('controls'));
  const topRow = el('div', 'controls-top');
  const search = field(t('memory.search'), state.q, (value) => {
    state.q = value;
    state.pageNum = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refresh, 300);
  }, { className: 'search', placeholder: t('memory.searchHint'), hideLabel: true });
  search.input.id = 'memory-query';
  const agentChoices = [['', t('memory.allAgents')], ...(data.agents || []).map((a) => [text(a), text(a)])];
  put(topRow, search.wrap, select(t('memory.agent'), agentChoices, state.agent, (value) => { state.agent = value; state.pageNum = 1; refresh(); }, { className: 'agent-filter' }));
  controls.append(topRow);

  const chips = el('div', 'chips');
  for (const [value, label] of [['', t('memory.all')], ...Object.entries(typeNames())]) {
    const count = value ? (data.counts?.[value] ?? 0) : (data.total ?? items.length);
    const chip = button('', () => { state.type = value; state.pageNum = 1; refresh(); }, value ? `chip chip-${typeKey(value)}` : 'chip chip-all');
    chip.setAttribute('aria-pressed', state.type === value ? 'true' : 'false');
    put(chip, span(label, 'chip-label'), span(count, 'chip-count mono'));
    chips.append(chip);
  }
  controls.append(chips);
}

function renderMemories(data) {
  const items = data.items || [];
  const focused = document.activeElement === byId('memory-query');
  const cursor = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  byId('memory-count').textContent = String(data.total ?? items.length);
  byId('page-subtitle').textContent = t('memory.count', { count: items.length, total: data.total ?? items.length });
  renderMemoryControls(data);
  const search = { input: byId('memory-query') };
  setWorkspaceLayout('split');

  const list = el('section', 'list-panel');
  list.setAttribute('aria-label', t('memory.list'));
  const scroll = el('div', 'list-scroll');
  let activeRow = null;
  if (!items.length) {
    scroll.append(message(t('memory.empty'), state.q || state.type || state.agent ? t('memory.emptyFilter') : t('memory.emptyStart'), () => {
      state.q = '';
      state.type = '';
      state.agent = '';
      state.pageNum = 1;
      refresh();
    }));
  } else {
    const chosen = selected(items);
    if (!state.selectedId || !items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(chosen.id);
    for (const item of items) {
      const isCurrent = text(item.id) === state.selectedId;
      const row = memoryRow(item, isCurrent, () => {
        state.selectedId = text(item.id);
        state.mode = '';
        renderMemories(data);
      });
      if (isCurrent) activeRow = row;
      scroll.append(row);
    }
  }
  list.append(scroll);

  if (!state.q && (data.total || 0) > (data.pageSize || 50)) {
    const pager = el('div', 'pager');
    const prev = button(t('memory.previous'), () => { state.pageNum--; refresh(); });
    prev.disabled = state.pageNum <= 1;
    const next = button(t('memory.next'), () => { state.pageNum++; refresh(); });
    next.disabled = state.pageNum * (data.pageSize || 50) >= data.total;
    put(pager, prev, span(t('memory.page', { page: state.pageNum }), 'pager-label mono'), next);
    list.append(pager);
  }

  const detail = el('aside', 'detail-panel');
  detail.setAttribute('aria-label', t('memory.detail'));
  const inner = el('div', 'detail-inner');
  if (state.mode === 'add') renderMemoryForm(inner, null);
  else if (selected(items)) renderMemoryDetail(inner, selected(items));
  else inner.append(message(t('memory.noneSelected'), t('memory.selectHint')));
  detail.append(inner);

  put(clear(byId('workspace')), list, detail);
  bindListScroll(scroll, 'memories', activeRow);
  if (focused) {
    search.input.focus();
    search.input.setSelectionRange(...cursor);
  }
}

function renderMemoryDetail(host, item) {
  const header = el('header', 'detail-header');
  const titleEl = el('h2', 'detail-title', item.title || t('common.untitled'));
  const meta = el('div', 'detail-meta');
  const repoTail = pathTail(item.cwd || item.repo);
  put(meta, typeBadge(item.type), item.muted ? span(t('memory.mutedBadge'), 'badge badge-muted') : null, agentNode(item.agent), repoTail ? span(repoTail, 'meta-pill mono') : null, span(relative(item.ts), 'meta-time mono'));
  put(header, titleEl, meta);
  host.append(header);
  if (state.mode === 'edit') { renderMemoryForm(host, item); return; }
  if (state.mode === 'forget') { renderForgetForm(host, item); return; }

  put(host, el('div', 'detail-body', item.text || t('common.noBody')));

  if (item.tags?.length) {
    const tags = el('div', 'tags');
    for (const tag of item.tags) tags.append(span(tag, 'tag'));
    host.append(tags);
  }

  const auto = (item.tags || []).includes('auto');
  const reviewer = item.reviewedBy || (item.tags || []).find((tag) => tag.startsWith('ok:'))?.slice(3);
  put(host, metadata([
    [t('common.source'), auto ? t('memory.autoSource', { agent: item.agent }) : t('memory.manualSource', { agent: item.agent })],
    [t('common.review'), reviewer || (auto ? t('memory.unmarked') : t('memory.reviewUnneeded'))],
    [t('common.id'), item.id, true],
  ]));

  const actions = el('div', 'button-row detail-actions');
  const leftActions = el('div', 'button-group');
  const muteButton = item.muted
    ? button(t('memory.unmute'), () => perform('/api/unmute', { id: item.id }, () => setFlash('flash.unmuted', { path: '/api/mute', body: { id: item.id }, after: () => setFlash('flash.muted', null) })), 'button')
    : button(t('memory.mute'), () => perform('/api/mute', { id: item.id }, () => setFlash('flash.muted', { path: '/api/unmute', body: { id: item.id }, after: () => setFlash('flash.unmuted', null) })), 'button');
  put(leftActions,
    button(t('memory.edit'), () => { state.mode = 'edit'; renderMemories(state.cache.memories); }, 'button'),
    muteButton,
    button(t('memory.copyId'), () => navigator.clipboard.writeText(text(item.id)).then(() => setFlash('memory.copied', null)).catch(() => setFlash('memory.copyFailed', null)), 'button button-ghost'));
  put(actions, leftActions, button(t('memory.forget'), () => { state.mode = 'forget'; renderMemories(state.cache.memories); }, 'button subtle-danger'));
  host.append(actions);
}

function renderMemoryForm(host, item) {
  const draft = formDraft(item ? 'edit' : 'add', item, { title: item?.title || '', text: item?.text || '', tags: (item?.tags || []).join(', '), type: item?.type || 'fact' });
  const form = el('form', 'form');
  if (!item) form.append(el('h2', 'detail-title', t('memory.add')));
  const title = field(t('form.title'), draft.values.title, (value) => { draft.values.title = value; }, { required: true, maxLength: 500 });
  const body = field(t('form.body'), draft.values.text, (value) => { draft.values.text = value; }, { multiline: true });
  const tags = field(t('form.tags'), draft.values.tags, (value) => { draft.values.tags = value; });
  const choices = Object.entries(typeNames()).map(([value, label]) => [value, label]);
  if (item?.type && !typeNames()[item.type]) choices.push([item.type, Object.hasOwn(en, 'type.' + item.type) ? t('type.' + item.type) : item.type]);
  const type = select(t('form.type'), choices, draft.values.type, (value) => { draft.values.type = value; });
  put(form, title.wrap, body.wrap, tags.wrap, type, el('p', 'form-note', item ? (item.muted ? t('form.editNoteMuted') : t('form.editNote')) : t('form.addNote')));
  const actions = el('div', 'button-row');
  put(actions, button(item ? t('form.save') : t('memory.add'), () => form.requestSubmit(), 'button-primary'), button(t('common.cancel'), () => { discardDraft(draft); renderMemories(state.cache.memories || { items: [] }); }));
  form.append(actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = {
      title: title.input.value,
      text: body.input.value,
      type: type.querySelector('select').value,
      tags: tags.input.value.split(',').map((part) => part.trim()).filter(Boolean),
    };
    const oldId = item?.id;
    const wasMuted = Boolean(item?.muted);
    submitDraft(draft, item ? '/api/edit' : '/api/add', item ? { id: oldId, ...fields } : fields, (result) => {
      discardDraft(draft);
      const view = state.page === 'memories' ? state : state.views.get('memories');
      if (view && !view.mode) view.selectedId = text(result.record?.id);
      if (item) {
        setFlash(wasMuted ? 'flash.savedMuted' : 'flash.saved', {
          path: '/api/undo-edit',
          body: { id: result.record?.id, previousId: result.previousId || oldId },
          after: (undo) => { state.selectedId = text(undo.record?.id); setFlash('flash.editUndone', null); },
        }, { title: fields.title });
      } else {
        setFlash('flash.added', {
          path: '/api/forget',
          body: { id: result.record?.id, reason: t('reason.undoAdd') },
          after: () => setFlash('flash.addUndone', null),
        }, { title: fields.title });
      }
    });
  });
  lockDraft(form, draft);
  host.append(form);
}

function renderForgetForm(host, item) {
  const draft = formDraft('forget', item, { reason: '' });
  const box = el('div', 'danger-box');
  const wasMuted = Boolean(item?.muted && state.page === 'memories');
  put(box, el('strong', '', t(state.page === 'handoffs' ? 'forget.handoff' : 'forget.memory')), el('p', '', t('forget.note')), wasMuted ? el('p', 'form-note', t('forget.mutedNote')) : null);
  const reason = field(t('forget.reason'), draft.values.reason, (value) => { draft.values.reason = value; });
  box.append(reason.wrap);
  const actions = el('div', 'button-row');
  put(actions,
    button(t('forget.confirm'), () => submitDraft(draft, '/api/forget', { id: item.id, reason: reason.input.value }, () => {
      discardDraft(draft);
      setFlash(wasMuted ? 'flash.forgottenMuted' : 'flash.forgotten', {
        path: '/api/restore',
        body: { id: item.id },
        after: (result) => { state.selectedId = text(result.record?.id); setFlash('flash.restored', null); },
      });
    }), 'button-danger'),
    button(t('common.cancel'), () => { discardDraft(draft); (state.page === 'handoffs' ? renderHandoffs : renderMemories)(state.cache[state.page]); }));
  box.append(actions);
  lockDraft(box, draft);
  host.append(box);
}

function handoffBlocks(item) {
  const parts = [];
  if (item.done) parts.push(['done', t('handoff.sectionDone'), item.done]);
  if (item.pending || item.open) parts.push(['open', t('handoff.sectionPending'), item.pending || item.open]);
  if (item.next) parts.push(['next', t('handoff.sectionNext'), item.next]);
  if (!parts.length) return el('div', 'detail-body', item.text || t('common.noBody'));
  const stack = el('div', 'handoff-blocks');
  for (const [kind, heading, body] of parts) {
    const block = el('section', `handoff-block is-${kind}`);
    const head = el('div', 'handoff-block-head');
    put(head, el('span', `status-dot is-${kind}`), el('h3', '', heading));
    put(block, head, el('p', 'detail-body', body));
    stack.append(block);
  }
  return stack;
}

function fileText(file) {
  if (typeof file === 'string') return file;
  return [file?.path, ...(file?.ops || [])].filter(Boolean).join(' \u00b7 ');
}

function renderHandoffs(data) {
  const controls = clear(byId('controls'));
  const repos = data.repos || [];
  if (!state.repo && data.repo) state.repo = data.repo;
  controls.append(select(t('common.repo'), [['', t('handoff.recent')], ...repos.map((repo) => [text(repo), text(repo)])], state.repo, (value) => {
    state.repo = value;
    state.selectedId = '';
    refresh();
  }, { className: 'repo-select' }));
  setWorkspaceLayout('split');

  const items = data.items || [];
  const list = el('section', 'list-panel');
  list.setAttribute('aria-label', t('handoff.list'));
  const scroll = el('div', 'list-scroll');
  let activeRow = null;
  if (!items.length) scroll.append(message(t('handoff.empty'), t('handoff.emptyHint')));
  else {
    const current = selected(items);
    if (!items.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const item of items) {
      const doneClip = text(item.done).length > 40 ? text(item.done).slice(0, 40) + '\u2026' : text(item.done);
      const isCurrent = text(item.id) === state.selectedId;
      const row = memoryRow(
        { ...item, type: 'handoff', title: item.title || t('handoff.rowTitle', { text: doneClip }) },
        isCurrent,
        () => { state.selectedId = text(item.id); state.mode = ''; renderHandoffs(data); },
        snippetOf(item.done || item.open || item.next || item.text),
      );
      if (isCurrent) activeRow = row;
      scroll.append(row);
    }
  }
  list.append(scroll);

  const detail = el('aside', 'detail-panel');
  detail.setAttribute('aria-label', t('handoff.detail'));
  const inner = el('div', 'detail-inner');
  const item = selected(items);
  if (!item) inner.append(message(t('handoff.noneSelected'), t('handoff.selectHint')));
  else {
    const header = el('header', 'detail-header');
    const meta = el('div', 'detail-meta');
    put(meta, typeBadge('handoff'), agentNode(item.agent), span(relative(item.ts), 'meta-time mono'));
    put(header, el('h2', 'detail-title', item.title || t('handoff.title')), meta);
    put(inner, header, el('p', 'claim-note', t('handoff.claim')), handoffBlocks(item));
    if (item.files?.length) {
      const filesSection = el('section', 'detail-section');
      const manifest = el('ul', 'file-manifest mono');
      for (const f of item.files) manifest.append(el('li', '', fileText(f)));
      put(filesSection, el('h3', 'section-label', t('handoff.files')), manifest);
      inner.append(filesSection);
    }
    inner.append(metadata([[t('common.repo'), item.repo || item.cwd, true], [t('common.time'), relative(item.ts)], [t('common.id'), item.id, true]]));
    if (state.mode === 'forget') renderForgetForm(inner, item);
    else inner.append(put(el('div', 'button-row detail-actions'), button(t('handoff.forget'), () => { state.mode = 'forget'; renderHandoffs(data); }, 'button subtle-danger')));
  }
  const coverage = data.coverage || {};
  const note = el('p', 'coverage', t(coverage.since ? 'handoff.coverageSince' : 'handoff.coverageNever', {
    since: formatDate(coverage.since, language, true),
    waiting: coverage.waiting || 0,
  }));
  inner.append(note);
  detail.append(inner);
  put(clear(byId('workspace')), list, detail);
  bindListScroll(scroll, 'handoffs', activeRow);
}

function pendingBody(item) {
  return item.text
    || [item.title, item.done && t('handoff.done', { text: item.done }), (item.pending || item.open) && t('handoff.pending', { text: item.pending || item.open }), item.next && t('handoff.next', { text: item.next })].filter(Boolean).join('\n');
}

function renderPending(data) {
  const items = data.items || [];
  byId('pending-count').textContent = String(items.length);
  setWorkspaceLayout('split');

  const list = el('section', 'list-panel');
  list.setAttribute('aria-label', t('pending.list'));
  const scroll = el('div', 'list-scroll');
  let activeRow = null;
  if (!items.length) scroll.append(message(t('pending.empty'), t('pending.emptyHint')));
  else {
    const ordered = orderedPendingItems(items);
    const current = selected(ordered);
    if (!ordered.some((item) => text(item.id) === state.selectedId)) state.selectedId = text(current.id);
    for (const [kind, label] of [['experience', t('pending.experience')], ['handoff', t('nav.handoffs')]]) {
      const group = ordered.filter((item) => item.kind === kind);
      if (!group.length) continue;
      scroll.append(el('div', 'group-heading', `${label} (${group.length})`));
      for (const item of group) {
        const isCurrent = text(item.id) === state.selectedId;
        const row = memoryRow(
          { ...item, type: kind === 'handoff' ? 'handoff' : item.type || 'fact', title: item.title || pendingBody(item).slice(0, 50) },
          isCurrent,
          () => { state.selectedId = text(item.id); state.mode = ''; renderPending(data); },
          snippetOf(pendingBody(item)),
        );
        if (isCurrent) activeRow = row;
        scroll.append(row);
      }
    }
  }
  list.append(scroll);

  const detail = el('aside', 'detail-panel');
  detail.setAttribute('aria-label', t('pending.detail'));
  const inner = el('div', 'detail-inner');
  const item = selected(items);
  if (!item) inner.append(message(t('pending.noneSelected'), t('pending.selectHint')));
  else {
    const header = el('header', 'detail-header');
    const meta = el('div', 'detail-meta');
    put(meta, typeBadge(item.kind === 'handoff' ? 'handoff' : item.type || 'fact'), agentNode(item.agent), item.ts ? span(relative(item.ts), 'meta-time mono') : null);
    put(header, el('h2', 'detail-title', item.title || t('pending.title')), meta);
    put(inner, header, el('div', 'detail-body', pendingBody(item)));

    const quotes = Array.isArray(item.quotes) ? item.quotes.join('\n\n') : '';
    if (quotes || item.excerpt) {
      const qSec = el('section', 'detail-section');
      put(qSec, el('h3', 'section-label', t('pending.quotes')), el('blockquote', 'quote-block', quotes || item.excerpt));
      inner.append(qSec);
    }

    inner.append(metadata([
      [t('common.source'), item.sourceFile || item.source || item.session || '', true],
      [t('pending.position'), Array.isArray(item.window) ? item.window.join('\u2013') : item.window || item.position || '', true],
      [t('common.id'), item.id, true],
    ]));

    const actions = el('div', 'button-row detail-actions');
    actions.append(button(t('pending.approve'), () => perform('/api/review', { id: item.id, decision: 'approve' }, (result) => {
      const id = result.record?.id;
      const draft = state.drafts.get(draftKey('pending', 'reject', item.id));
      if (draft) discardDraft(draft);
      setFlash('flash.approved', id ? { path: '/api/forget', body: { id, reason: t('reason.undoApprove') }, after: () => setFlash('flash.approvalUndone', null) } : null);
    }), 'button-primary'));
    actions.append(button(t('pending.reject'), () => { state.mode = 'reject'; renderPending(data); }, 'button subtle-danger'));
    inner.append(actions);

    if (state.mode === 'reject') {
      const draft = formDraft('reject', item, { reason: '' });
      const reason = field(t('pending.reason'), draft.values.reason, (value) => { draft.values.reason = value; }, { required: true });
      const form = el('form', 'form reject-form');
      const formActions = el('div', 'button-row');
      put(formActions,
        button(t('pending.confirmReject'), () => form.requestSubmit(), 'button-danger'),
        button(t('common.cancel'), () => { discardDraft(draft); renderPending(data); }));
      put(form, reason.wrap, formActions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (reason.input.value.trim()) {
          submitDraft(draft, '/api/review', { id: item.id, decision: 'reject', reason: reason.input.value.trim() }, () => {
            discardDraft(draft);
            setFlash('flash.rejected', null);
          });
        }
      });
      lockDraft(form, draft);
      inner.append(form);
    }
  }
  detail.append(inner);
  put(clear(byId('workspace')), list, detail);
  bindListScroll(scroll, 'pending', activeRow);
}

function renderPresence(data) {
  const items = data.items || [];
  byId('presence-count').textContent = String(items.length);
  byId('page-subtitle').textContent = t('presence.count', { count: items.length });
  byId('collision').hidden = true;
  setWorkspaceLayout('single');

  const panel = el('section', 'wide-canvas');
  panel.setAttribute('aria-label', t('presence.label'));

  if (data.collisions?.length) {
    const box = el('div', 'collision-card');
    const titleRow = el('div', 'collision-card-head');
    put(titleRow, el('span', 'collision-dot'), el('strong', '', t('collision.title')));
    box.append(titleRow);
    for (const c of data.collisions) {
      box.append(el('p', 'mono', t('collision.entry', { agents: (c.agents || []).join(t('collision.join')), cwd: c.cwd })));
    }
    panel.append(box);
  }

  if (!items.length) {
    panel.append(message(t('presence.empty'), t('presence.emptyHint'), null, 'empty-box empty-card'));
  } else {
    const grid = el('div', 'presence-grid');
    for (const item of items) {
      const card = el('article', 'presence-card');
      const head = el('div', 'presence-card-head');
      const livePill = el('span', 'live-pill');
      put(livePill, el('span', 'live-dot'), span(t('presence.live')));
      put(head, agentNode(item.agent), livePill);
      put(card, head, metadata([
        [t('presence.directory'), item.cwd, true],
        [t('presence.task'), item.task || t('presence.notProvided')],
        [t('presence.activity'), relative(item.ts), true],
      ]));
      grid.append(card);
    }
    panel.append(grid);
  }
  clear(byId('workspace')).append(panel);
}

function renderDiffPre(rawText) {
  const pre = el('pre', 'history-diff');
  const lines = String(rawText || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let cls = 'diff-line';
    if (/^\s*\+[^+]/.test(line) || /^\s*(?:After:|New\b)/.test(line)) cls += ' is-add';
    else if (/^\s*-[^-]/.test(line) || /^\s*(?:Before:|Old\b)/.test(line)) cls += ' is-del';
    else if (/^\s{4}\S/.test(line)) cls += ' is-head';
    pre.append(el('span', cls, line + (i < lines.length - 1 ? '\n' : '')));
  }
  return pre;
}

function renderHistory(data) {
  const controls = clear(byId('controls'));
  const topRow = el('div', 'controls-top');
  const path = field(t('history.path'), state.historyPath, (value) => { state.historyPath = value; }, { className: 'search', placeholder: t('history.pathHint'), hideLabel: true });
  path.input.id = 'history-query';
  path.input.addEventListener('keydown', (event) => { if (event.key === 'Enter') refresh(); });
  put(topRow, path.wrap, button(t('history.query'), refresh, 'button-primary'));
  controls.append(topRow);
  setWorkspaceLayout('single');

  const items = data.items || [];
  if (state.historyPath) byId('page-subtitle').textContent = t('history.count', { count: items.length });

  const panel = el('section', 'wide-canvas');
  panel.setAttribute('aria-label', t('history.label'));
  if (!items.length) {
    panel.append(message(t('history.empty'), state.historyPath ? t('history.emptyPath') : t('history.emptyStart'), null, 'empty-box empty-card'));
  } else {
    const timeline = el('div', 'history-timeline');
    for (const item of items) {
      const details = el('details', 'history-card');
      const summary = el('summary', 'history-summary');
      const statusCls = item.status === 'ok' ? 'is-ok' : item.status === 'error' ? 'is-error' : 'is-unknown';
      const statusLabel = historyText(item.statusText, language) || t(Object.hasOwn(en, 'history.status.' + item.status) ? 'history.status.' + item.status : 'common.unknown');
      const left = el('span', 'history-summary-main');
      put(left, agentNode(item.agent), span(item.tool || t('history.unknownTool'), 'tool-pill mono'), span(statusLabel, `status-pill ${statusCls}`));
      put(summary, left, span(relative(item.ts), 'row-time mono'));

      const body = el('div', 'history-card-body');
      const context = typeof item.context === 'string' ? item.context : item.context?.snippet;
      const request = typeof item.request === 'string' ? item.request : item.request?.snippet;
      put(body, el('p', 'history-context', context || t('history.noContext')));
      if (request) body.append(el('p', 'history-request muted', t('history.previousRequest', { request })));
      if (item.fileEntries?.length || item.files?.length) {
        const opsText = item.fileEntries
          ? item.fileEntries.map((entry) => entry.op + ' ' + (entry.path ?? t('history.pathUnknown')) + (entry.moveTo ? ' \u2192 ' + entry.moveTo : '')).join(' \u00b7 ')
          : item.files.join(' \u00b7 ');
        body.append(el('p', 'history-files mono', opsText));
      }
      body.append(renderDiffPre(historyText(item.diff, language) || t('history.noDiff')));
      put(details, summary, body);
      timeline.append(details);
    }
    panel.append(timeline);
  }
  clear(byId('workspace')).append(panel);
}

function renderStatic() {
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
  byId('language').value = language;
  applyTheme();
}

function repaint() {
  renderStatic();
  renderChrome();
  renderFlash();
  if (!launchToken) { byId('auth-warning').textContent = t('auth.missing'); return; }
  if (state.cache.presence) renderCollision(state.cache.presence);
  if (state.page === 'memories' && (state.loading || state.loadError)) renderMemoryControls(state.cache.memories || { items: [] });
  if (state.loadError) { showError(state.page, state.loadError, refresh); return; }
  if (state.loading) { renderLoading(); return; }
  const data = state.cache[state.page];
  if (data) ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending, presence: renderPresence, history: renderHistory })[state.page](data);
}

function changeLanguage(value) {
  language = normalizeLanguage(value);
  try { localStorage.setItem(LANGUAGE_KEY, language); } catch { /* Preference write failure is non-fatal. */ }
  const expanded = [...document.querySelectorAll('main details')].map((node) => node.open);
  repaint();
  document.querySelectorAll('main details').forEach((node, index) => { node.open = !!expanded[index]; });
}

function stepSelection(delta) {
  if (state.mode || state.loading || state.loadError || state.busy || !launchToken) return;
  const data = state.cache[state.page];
  const rawItems = data?.items || [];
  const items = state.page === 'pending' ? orderedPendingItems(rawItems) : rawItems;
  if (!items.length) return;
  const idx = items.findIndex((item) => text(item.id) === state.selectedId);
  const nextIdx = Math.max(0, Math.min(items.length - 1, (idx < 0 ? 0 : idx) + delta));
  if (nextIdx === idx) return;
  state.selectedId = text(items[nextIdx].id);
  revealSelected = true;
  ({ memories: renderMemories, handoffs: renderHandoffs, pending: renderPending })[state.page]?.(data);
}

if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', (event) => {
    const tag = String(event.target?.tagName || '').toLowerCase();
    const editing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (event.key === 'Escape') {
      if (editing && typeof event.target?.blur === 'function') event.target.blur();
      else if (state.flash) { state.flash = null; renderFlash(); }
      return;
    }
    if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === '/') {
      const target = byId('memory-query') || byId('history-query');
      if (target) {
        event.preventDefault();
        setTimeout(() => target.focus(), 0);
      }
    } else if (launchToken && !state.loading && !state.loadError && !state.busy && (event.key === 'ArrowDown' || event.key === 'j') && ['memories', 'handoffs', 'pending'].includes(state.page)) {
      event.preventDefault();
      stepSelection(1);
    } else if (launchToken && !state.loading && !state.loadError && !state.busy && (event.key === 'ArrowUp' || event.key === 'k') && ['memories', 'handoffs', 'pending'].includes(state.page)) {
      event.preventDefault();
      stepSelection(-1);
    }
  });
}

byId('language').addEventListener('change', (event) => changeLanguage(event.target.value));
if (byId('theme-toggle')) byId('theme-toggle').addEventListener('click', cycleTheme);
renderStatic();
byId('local-address').textContent = location.host;
for (const nav of byId('nav-items').querySelectorAll('button[data-page]')) nav.addEventListener('click', () => changePage(nav.dataset.page));
refresh();
